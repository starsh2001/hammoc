/**
 * Product engine adapter (Story 52.1, AC6 / SM Decision 3).
 *
 * Fires REAL session turns by CALLING the existing entry points only (hard
 * constraint 2 — zero signature/behavior changes):
 *  - a new session's first turn goes through `spawnSessionTurn` (the
 *    headless-stream spawn primitive; the server-issued id returns
 *    immediately, the turn streams detached);
 *  - a resume turn on an existing session follows the retired queue
 *    runner's precedent (Story 55.5) — wait until the session is free, then
 *    claim it (`claimRunnerTurn`: the free check and the stream registration
 *    in ONE synchronous step — the arbitration discipline queueService
 *    documented) and drive ChatService with the shared callback builder.
 *    ISSUE-161: "free" also means no queued user turn is waiting — the user
 *    goes first — and the session stays held until the answer is collected.
 *
 * Either way the transcript lands in the REAL session store — which is what
 * makes the recovery ladder's source of truth real (the 51.3 spike's direct
 * SDK import is retired for exactly this reason).
 *
 * Story 55.3: the adapter is per-session engine-aware. A session whose
 * acquisition fixed `engine: 'codex'` (or an id/name load resolving to a
 * codex provider) branches to the codex paths — spawn via the same
 * `spawnSessionTurn` (provider-routed, 44.2/44.3), resume via
 * `createChatEngine('codex', …)` (the queue segment precedent), judgment via
 * the 52.5 rollout judge in content+occurrence mode. The codex-specific
 * decisions live in `productEngineCodex.ts` (vitest-covered); the Claude
 * paths below are byte-unchanged.
 *
 * This module is imported by the isolated harness (harness/) and NEVER by
 * the vitest suite — unit tests run on the mock adapter (zero cost).
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import type { ChatOptions, DiskSpaceWait, PermissionMode } from '@hammoc/shared';
import { diskSpaceMonitor } from '../diskSpaceMonitor.js';
import {
  claimRunnerTurn,
  createRunnerCanUseTool,
  evictResidentEngine,
  finalizeStream,
  holdRunnerTurn,
  hydrateSessionBuffer,
  isSessionFreeForRunner,
  rekeyStream,
  reportDroppedSteers,
  spawnSessionTurn,
  stopRunningStream,
  broadcastStreamChange,
  UNATTENDED_DISALLOWED_TOOLS,
  type FinalizedTurn,
  type SpawnedTurn,
} from '../../handlers/websocket.js';
import { buildStreamCallbacks, type CallbackBuilderDeps } from '../../handlers/streamCallbacks.js';
import { createChatEngine } from '../chatEngineFactory.js';
import { resolveClaudeTurnSettings } from '../claudeTurnSettings.js';
import { ChatService } from '../chatService.js';
import { codexCliService } from '../codexCliService.js';
import { codexConversationPolicy, resolveCodexModelEffort, withConversationCodexPolicy } from '../codexConversationPolicy.js';
import { hammocMcpEndpointUrl } from '../hammocMcpService.js';
import { createMcpCallRecorder } from '../observabilityService.js';
import { orphanCleanupSettled } from '../orphanEngineCleanup.js';
import { projectService } from '../projectService.js';
import { sessionService } from '../sessionService.js';
import { getTurnOutcome } from '../../utils/sessionTurnLedger.js';
import { mcpSessionRegistry } from '../../utils/mcpSessionRegistry.js';
import { createLogger } from '../../utils/logger.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import {
  assertCodexAvailability,
  buildCodexResumeOptions,
  buildCodexSpawnRequest,
  codexDefaultsForRunLevel,
  codexPromptOccurrences,
  harvestLatestCodexTurn,
  judgeCodexSession,
} from './productEngineCodex.js';
import {
  forkCopiedUuids,
  harvestLatestTurn,
  joinAnswerBlocks,
  judgeFromTranscript,
  transcriptHasAssistantMessage,
} from './transcriptJudge.js';
import { permissionModeWidens } from './policy.js';
import type { EngineSendArgs, EngineTurnResult, RecoveryJudgment, ScriptEngine } from './types.js';

const log = createLogger('productEngine');

const SETTLE_POLL_MS = 500;
const HARVEST_RETRY_MS = 500;
const HARVEST_RETRIES = 20;
/** The disk-space wait measures the volumes again this often. */
const DISK_WAIT_POLL_MS = 2_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface ProductEngineOptions {
  projectSlug: string;
  workingDirectory: string;
  model?: string;
  /** Recovery judgment waits until the transcript has been quiet this long
   * (RU-14 7th-pass #3); default TRANSCRIPT_QUIET_MS. */
  transcriptQuietMs?: number;
  /** …but at most this long, then the judgment is refused as indeterminate. */
  transcriptQuietCapMs?: number;
  /** Fixed permission mode for every turn (tests/harness). Absent = the
   * product behavior (2026-10 unattended-mode change): resolve the
   * project's EFFECTIVE mode per turn — see resolveTurnMode. */
  permissionMode?: PermissionMode;
  /** How often the disk-space wait measures again; default DISK_WAIT_POLL_MS. */
  diskWaitPollMs?: number;
}

/** A turn a crashed server left behind can keep writing its transcript (an
 * engine that outlived its parent — the boot's orphan cleanup, which the
 * judgment waits for, kills the ones the dead run recorded; an engine it
 * could not record or kill is left to this wait). Judging a transcript
 * still being written — and then driving the session again — would run the
 * turn twice at once. 10 s of silence is the evidence it has stopped;
 * waiting is capped so a stuck judgment surfaces instead of hanging. */
const TRANSCRIPT_QUIET_MS = 10_000;
const TRANSCRIPT_QUIET_CAP_MS = 120_000;

/**
 * Contract ladder ② has no session-targeted promptless continue in the SDK
 * (51.3 measured: `continue` targets the cwd's latest session and excludes
 * `resume`) — ② is realized as resume + a minimal continuation nudge.
 * Exported for the adapter tests (RU-14 verify T-2): the codex judge's
 * nudge-harvest wiring passes this exact text, so a drifted copy in a test
 * would pin nothing.
 */
export const CONTINUE_NUDGE =
  'Continue. If you already completed my previous instruction, repeat that answer exactly; otherwise finish it now.';

/**
 * The requery (Story 59.1 — ISSUE-166 detail 7): sent when someone else's
 * messages follow the runner's instruction in its conversation — they
 * interjected, or the turn was stopped and someone talked since (ISSUE-161).
 * "My previous instruction" would name THEIR last message, so the original
 * rides along quoted, and the answer must take those messages in: finish
 * the instruction, end in the form it asks for, or — already finished —
 * give the final answer again, updated for what changed.
 */
export function quotedContinueNudge(prompt: string): string {
  return `Your work on the instruction quoted below was interjected: the messages after it in this conversation came from someone else and may correct or extend it. Finish the instruction now, taking those messages into account, and end with its final answer in exactly the form the instruction asks for. If it is already finished, give that final answer again, updated for anything that changed since.\n\n<instruction>\n${prompt}\n</instruction>`;
}

/**
 * The ISSUE-161 quoted nudge this requery replaced — still recognized as the
 * runner's own (judge wiring), so a conversation holding one sent before the
 * change does not read it as someone else's message and ask once more.
 */
export function legacyQuotedContinueNudge(prompt: string): string {
  return `Continue the instruction quoted below — it was interrupted, and the messages after it in this conversation are not part of it. If you already completed it, repeat that answer exactly; otherwise finish it now.\n\n<instruction>\n${prompt}\n</instruction>`;
}

/** Every nudge form the runner may have sent for `prompt` — the judges'
 * runner-nudge recognition (harvest anchor, interjection evidence). */
function runnerNudgesFor(prompt: string): string[] {
  return [CONTINUE_NUDGE, quotedContinueNudge(prompt), legacyQuotedContinueNudge(prompt)];
}

/**
 * RU-14 verify #2: how long a codex spawn may wait for its REAL thread id.
 * The entry point's own bound (30 s) fit the MCP tool's interactive caller;
 * for the runner a slow codex boot is not "delivery unknown" — it is just
 * slow, and giving up early manufactured exactly the unknowable state the
 * recovery ladder cannot judge (no id = nothing to judge on resume). Ten
 * minutes keeps the wait far under the host's default turn timeout (30 min,
 * policy.ts), so a genuine hang still surfaces as the host's own timeout
 * discipline; only the id never surfacing AT ALL remains delivery-unknown.
 */
export const CODEX_SPAWN_ID_WAIT_MS = 10 * 60_000;

/**
 * RU-14.3 v2 verify12 신규-A: the resume legs' live text, kept as the
 * engine's text BLOCKS so the answer joins them by the shared block rule
 * (`joinAnswerBlocks`) — the same value the transcript/rollout harvest gives
 * for that turn. A chunk's `messageId` names its block (Claude stream: one id
 * per main-chain text block; Codex: the agentMessage `itemId`), so a new id
 * opens a new block; a chunk without one continues the current block.
 */
function collectTextBlock(blocks: { id?: string; text: string }[], chunk: { messageId?: string; content: string }): void {
  const current = blocks[blocks.length - 1];
  if (current !== undefined && (!chunk.messageId || chunk.messageId === current.id)) current.text += chunk.content;
  else blocks.push({ id: chunk.messageId || undefined, text: chunk.content });
}

/** A turn its conversation's Stop ended before it answered (the chat Stop
 * button, `hammoc_session_stop`) — the call fails as stopped, not as an
 * engine fault, whatever reply the turn left (2026-10-11). */
function turnStoppedError(sessionId: string): ScriptRunnerError {
  return new ScriptRunnerError(
    SCRIPT_RUNNER_ERRORS.TURN_STOPPED,
    `the turn on session ${sessionId} was stopped from its conversation before it answered`,
  );
}

/** A turn the server's shutdown ended by closing its engine (RU-02 v2 verify12
 * 신규-B) — see SCRIPT_RUNNER_ERRORS.SERVER_CLOSING. */
function serverClosingError(sessionId: string): ScriptRunnerError {
  return new ScriptRunnerError(
    SCRIPT_RUNNER_ERRORS.SERVER_CLOSING,
    `the server closed the engine of session ${sessionId} while shutting down, before the turn answered`,
  );
}

/** A Codex turn the engine ended on an error — the envelope the limit
 * auto-resume observer identifies as Codex (`codex turn ended in an API
 * error: <notice>`), whether the stream reported it (resume leg) or the
 * rollout's task_complete did (harvest — SR-B v2 #26 / ISSUE-174). */
function codexTurnApiError(notice: string): ScriptRunnerError {
  return new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, `codex turn ended in an API error: ${notice}`);
}

/** How a resume turn ended, for the turn-end ledger: both resume legs end through finalizeStream. */
function resumeTurnEnd(
  signal: AbortSignal,
  response: { isError?: boolean; content?: string; startupFailure?: { message: string } } | undefined,
  engineError: string | null,
): FinalizedTurn {
  // RU-01.2.1 verify25 신규-A: a refused start has an empty body — its explanation is the engine's own words.
  const errorSummary = engineError ?? (response?.isError ? (response.startupFailure?.message || response.content) : undefined);
  return { success: response !== undefined && !response.isError && engineError === null, signal, ...(errorSummary ? { errorSummary } : {}) };
}

export class ProductScriptEngine implements ScriptEngine {
  readonly name = 'product';
  callCount = 0;

  /** Fixed override (tests/harness) — absent in production. */
  private readonly permissionMode?: PermissionMode;

  constructor(private opts: ProductEngineOptions) {
    // 2026-10 unattended-mode change (owner decision, supersedes the RU-14
    // 8th-pass `dontAsk` pin): runner turns follow the project's EFFECTIVE
    // permission setting by default (project override > global > Ask —
    // projectService.getEffectivePermissionMode, the chat-send/schedule/
    // limit-auto-resume chain; resolved per turn so a settings change
    // applies from the next turn), and a script fixes a session's mode with
    // `session({ permissionMode })`. What made dontAsk mandatory — "nothing
    // answers an approval request on a runner-owned session" — is resolved
    // for real: a parked request now rides the ownership hooks (contract
    // ③'s approval-response exception becomes reachable) and the host stops
    // the turn-timeout clock while it waits, so a viewer answers it from
    // the session screen like any chat approval.
    this.permissionMode = opts.permissionMode;
  }

  /**
   * The permission mode of ONE turn: the session's acquisition-fixed choice
   * wins (the host already refused anything wider than the instance
   * ceiling); otherwise the project's effective setting, clamped DOWN to
   * the ceiling when the setting is wider (an MCP-spawned instance never
   * runs wider than its calling session — the 40.2 one-way valve). A
   * resolution failure falls back to `dontAsk` (fail-safe: auto-deny, never
   * auto-approve).
   */
  private async resolveTurnMode(args: EngineSendArgs): Promise<PermissionMode> {
    const fixed = (args.permissionMode as PermissionMode | undefined) ?? this.permissionMode;
    if (fixed) return fixed;
    // A run with a run level works at that level, whatever the project
    // setting says now — the level was chosen (or confirmed) at launch.
    if (args.runLevel !== undefined) return args.runLevel as PermissionMode;
    let effective: PermissionMode;
    try {
      effective = await projectService.getEffectivePermissionMode(this.opts.workingDirectory);
    } catch {
      effective = 'dontAsk';
    }
    const ceiling = args.permissionModeCeiling as PermissionMode | undefined;
    if (ceiling !== undefined && permissionModeWidens(ceiling, effective)) return ceiling;
    return effective;
  }

  /**
   * Does this turn auto-deny approval requests instead of parking them? A run
   * with a run level never waits for an approval — except on a session the
   * script pinned to a mode: that pin is the script author's explicit choice,
   * so a mode that asks keeps asking.
   */
  private deniesApprovals(args: EngineSendArgs): boolean {
    return args.runLevel !== undefined && args.permissionMode === undefined && this.permissionMode === undefined;
  }

  /**
   * The session's Hammoc MCP binding for a RESUME turn. The spawn leg gets it
   * from handleChatSend; a resume turn drives its engine directly and used to
   * run without one, so a script's second prompt on a session lost the
   * `hammoc_*` tools its first turn had. The token is the session's own
   * (issueForSession is idempotent per session — the spawn turn's token is
   * reused and its TTL slides). Injection stays additive: a failure means "no
   * Hammoc tools this turn", never a failed turn.
   */
  private hammocMcpFor(sessionId: string): ChatOptions['hammocMcp'] {
    try {
      const token = mcpSessionRegistry.issueForSession(sessionId, {
        projectSlug: this.opts.projectSlug,
        projectPath: this.opts.workingDirectory,
      });
      return { url: hammocMcpEndpointUrl(), token };
    } catch (err) {
      log.warn(`Hammoc MCP injection skipped for runner turn on ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * The MCP-call recording a RESUME turn carries (RU-14.3 v2 #9). Story 31.3
   * records every conversation turn's tool calls through the shared callback
   * builder; the spawn leg gets the recorder from handleChatSend, a resume
   * turn builds its callbacks itself and used to pass none, so a script's
   * second prompt on a session left no observability records. Comes with the
   * chat send's stop rule (RU-01.1.1 v2 #12): a tool result after a stop — the
   * conversation's Stop, or the host aborting the turn — is the engine's
   * filler, recorded as unanswered rather than failed.
   */
  private mcpRecordingFor(
    stream: { userInterrupted?: boolean; timedOut?: boolean },
    abortController: AbortController,
  ): Pick<CallbackBuilderDeps, 'mcpRecorder' | 'turnStopped'> {
    return {
      mcpRecorder: createMcpCallRecorder(() => this.opts.projectSlug),
      turnStopped: () => !!stream.userInterrupted || !!stream.timedOut || abortController.signal.aborted,
    };
  }

  transcriptPathFor(sessionId: string): string {
    return path.join(sessionService.getSessionsDir(this.opts.workingDirectory), `${sessionId}.jsonl`);
  }

  /** SDK sessions materialize on the first turn — defer. */
  async createSession(): Promise<string | null> {
    return null;
  }

  /**
   * Story 61.12: a fork is made by its first prompt, with the screen's own
   * fork (chat:send `resume + forkSession (+ resumeSessionAt)` through the
   * spawn leg) — its new id exists only once that turn starts, so defer.
   * A project whose turns go over the CLI cannot fork: the CLI engine reads
   * neither fork flag, so the "fork" would continue the origin itself.
   */
  async forkSession(_originSessionId: string, _opts?: { atMessageUuid?: string }): Promise<string | null> {
    await this.assertForkTransmission();
    return null;
  }

  private async assertForkTransmission(): Promise<void> {
    if ((await projectService.getEffectiveEngineMode(this.opts.workingDirectory)) === 'cli') {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.FORK_UNSUPPORTED,
        "session({ fork }) is not available in a project whose turns go over the CLI — the CLI engine cannot fork, its first turn would continue the origin conversation itself",
      );
    }
  }

  async send(args: EngineSendArgs): Promise<EngineTurnResult> {
    this.callCount++;
    const prompt =
      args.mode !== 'continue'
        ? args.prompt
        : args.quoteOriginal
          ? quotedContinueNudge(args.prompt)
          : CONTINUE_NUDGE;
    // ISSUE-161: every session this send takes a turn on stays HELD until the
    // answer is collected (released here, after the harvest) — a queued user
    // turn landing between the turn end and the harvest would be read as the
    // runner's result.
    const holds: Array<() => void> = [];
    const hold = (sessionId: string) => holds.push(holdRunnerTurn(sessionId));
    try {
      // Story 55.3 (SM Decision 2): per-session engine branch INSIDE the one
      // adapter — absent = the pre-55.3 Claude path, byte-for-byte.
      if (args.engine === 'codex') {
        return await (args.sessionId
          ? this.sendCodexResumeTurn(args.sessionId, prompt, args, hold)
          : this.sendCodexSpawnTurn(prompt, args, hold));
      }
      return await (args.sessionId
        ? this.sendResumeTurn(args.sessionId, prompt, args, hold)
        : this.sendSpawnTurn(prompt, args, hold));
    } finally {
      for (const release of holds) release();
    }
  }

  /** ISSUE-161: wait until the session is free for the runner — no stream on
   * it, no queued turn waiting to go first. The host calls this BEFORE taking
   * a global turn slot; the resume legs' own claim loop then only covers the
   * short race after it. */
  async waitForSessionTurn(sessionId: string, giveUp: () => boolean): Promise<void> {
    while (!giveUp() && !isSessionFreeForRunner(sessionId)) await sleep(SETTLE_POLL_MS);
  }

  /** RU-14.1 v2 #1: a codex turn carries no prompt uuid (SM Decision 3), so
   * its recovery finds it by text + occurrence — the host records how many
   * same-text turns the rollout held before the send. A Claude resume plants
   * the uuid the judge matches by: nothing to count. A rollout store that
   * cannot be read rejects (the locator's 14th-pass #7 rule). */
  async promptOccurrences(args: { sessionId: string; prompt: string; engine?: string }): Promise<number | undefined> {
    if (args.engine !== 'codex') return undefined;
    return codexPromptOccurrences(await this.codexRolloutPathFor(args.sessionId), args.sessionId, args.prompt);
  }

  /** Story 61.12: hold a fork's origin while the fork copies it — wait until
   * no turn runs on it (the host waited before the slot; this covers the
   * race after), then hold it in the same synchronous step, so a person's
   * send waits out the copy instead of writing into it. */
  private async holdForkOrigin(originSessionId: string, abortSignal?: AbortSignal): Promise<() => void> {
    while (!isSessionFreeForRunner(originSessionId)) {
      if (abortSignal?.aborted) {
        throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'turn aborted by host policy');
      }
      await sleep(SETTLE_POLL_MS);
    }
    return holdRunnerTurn(originSessionId);
  }

  /** 2026-10-11: hold the next turn while a volume the run writes to is below
   * the critical disk-space threshold (`diskSpaceCriticalGb`). Measured on
   * each check, so the turn goes as soon as space comes back. A monitor that
   * fails lets the turn go — a broken check must not stall every run. */
  async waitForDiskSpace(giveUp: () => boolean, onWaiting: (volumes: DiskSpaceWait[]) => void): Promise<void> {
    let reported = false;
    try {
      while (!giveUp()) {
        let short: DiskSpaceWait[];
        try {
          short = await diskSpaceMonitor.criticalVolumesFor(this.opts.workingDirectory);
        } catch (err) {
          log.warn(`disk-space wait skipped: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        if (short.length === 0) return;
        onWaiting(short);
        reported = true;
        await sleep(this.opts.diskWaitPollMs ?? DISK_WAIT_POLL_MS);
      }
    } finally {
      if (reported) onWaiting([]);
    }
  }

  /** The error for a turn whose answer cannot be read back — with the disk
   * shortage the monitor saw during the turn, the likely cause when there was
   * one (a full disk drops record lines without an error). */
  private async noAnswerError(message: string, turnStartedAt: number): Promise<ScriptRunnerError> {
    const note = await diskSpaceMonitor
      .describeShortageSince(turnStartedAt, this.opts.workingDirectory)
      .catch(() => '');
    return new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, `${message}${note}`);
  }

  // ------------------------------------------------------- new session (spawn)

  private async sendSpawnTurn(
    prompt: string,
    args: EngineSendArgs,
    hold: (sessionId: string) => void,
  ): Promise<EngineTurnResult> {
    const turnStartedAt = Date.now();
    // Story 61.12: a deferred fork's first turn — the screen's fork payload
    // on the same spawn leg (runner marks, approval hooks, turn mode, model).
    const fork = args.fork;
    let releaseOrigin: (() => void) | undefined;
    if (fork) {
      // The transmission may have changed since the fork opened.
      await this.assertForkTransmission();
      // An unknown fork point is refused by the engine only as a generic
      // resume error (Task 1 measurement) — name the cause, send nothing.
      if (
        fork.atMessageUuid !== undefined &&
        !(await transcriptHasAssistantMessage(this.transcriptPathFor(fork.originSessionId), fork.atMessageUuid))
      ) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.INVALID_STATE,
          `session({ fork, at }): ${fork.atMessageUuid} is not an assistant message of the origin conversation ${fork.originSessionId} — nothing was sent`,
        );
      }
      releaseOrigin = await this.holdForkOrigin(fork.originSessionId, args.abortSignal);
    }
    let spawned: Awaited<ReturnType<typeof spawnSessionTurn>>;
    try {
      spawned = await spawnSessionTurn({
        prompt,
        workingDirectory: this.opts.workingDirectory,
        projectSlug: this.opts.projectSlug,
        runnerTurn: true,
        permissionMode: await this.resolveTurnMode(args),
        ...(this.opts.model ? { model: this.opts.model } : {}),
        ...(fork
          ? {
              fork: {
                sourceSessionId: fork.originSessionId,
                ...(fork.atMessageUuid !== undefined ? { atMessageUuid: fork.atMessageUuid } : {}),
              },
            }
          : // RU-14.3 v2 #1: this leg IS the Claude leg — without the provider
            // a new session falls to the project's default engine (BS-46),
            // which may be Codex, while the id handed back is Claude's own.
            // A fork follows its (Claude) origin.
            { provider: 'claude' as const }),
        // 2026-10: a parked approval on the spawned turn reaches the host
        // (ownership registration + turn-clock stop) through these; the
        // spawn's canUseTool already surfaces the card to session viewers.
        ...(args.onApprovalRequest ? { onPermissionPark: args.onApprovalRequest } : {}),
        ...(args.onApprovalSettled ? { onPermissionSettle: args.onApprovalSettled } : {}),
        // Story 58.2: an unattended instance's turn auto-denies instead of parking.
        ...(args.unattended === true ? { unattended: true } : {}),
        ...(this.deniesApprovals(args) ? { denyApprovals: true } : {}),
      });
    } finally {
      // The copy is taken when the forked turn starts — the origin is free
      // for its own conversation again once the new id surfaced (or not).
      releaseOrigin?.();
    }
    if (!spawned.ok) {
      if (fork && spawned.kind === 'id-timeout') {
        // The Codex spawn rule (RU-14 14th-pass #2): the forked turn may
        // still be starting detached — delivery unknown, never auto-resent.
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN,
          'the fork did not surface its new session id within the wait bound — the forked turn may still be running detached, and no id was recorded, so RESUMING WILL FORK AND SEND THIS PROMPT AGAIN. Before resuming, check the session list for a new conversation holding this work; abort the instance instead if it already ran.',
        );
      }
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        `spawnSessionTurn failed: ${'message' in spawned ? spawned.message : spawned.kind}`,
      );
    }
    const sessionId = spawned.sessionId;
    hold(sessionId);
    // The server-issued id is definitive and the engine has taken the turn —
    // this acceptance signal IS the contractual 'sent' anchor (52.5 confirmed,
    // SM Decision 1). The transcript uuid does NOT replace it: the uuid is the
    // judgment's primary matching basis, a different role.
    try {
      await args.onAccepted?.(sessionId);
    } catch (err) {
      // RU-14 4th-pass #17: the detached turn is already running. Rejecting
      // here skips the settle loop — the only place that stops it — and the
      // host drops this attempt's abort handle, so the agent would work on
      // (and bill) behind a stopped instance. Stop it before failing.
      spawned.turn.stop();
      throw err;
    }

    // RU-14 10th pass: the stream can end WITHOUT a turn-ending result (a
    // LEDGER hold that expired with the engine still reporting running work,
    // or the engine dying mid-hold) and the transcript then shows the interim
    // reply ending like a final one. A tracker-only grace expiry is NOT this
    // — its held result is final (streamHandler.endedWithoutResult).
    // ISSUE-161: read from THIS turn's end, not the session's last turn — a
    // user turn after it would answer for it.
    const ended = await this.waitForTurnEnd(spawned.turn, args.abortSignal);
    if (ended.stopped) throw turnStoppedError(sessionId);
    // RU-02 v2 verify12 신규-B: the server's shutdown closed this turn's (resident) engine —
    // its result-less end is that close, not the engine failing. The host stops the run as
    // the restart's restore would; the resume judges the turn.
    if (ended.unfinished && ended.serverClosing) throw serverClosingError(sessionId);
    // The engine's own error, recorded at the turn's end — an engine that died
    // (its process exited) leaves this as the only account of why.
    const record = getTurnOutcome(sessionId);
    const cause = record?.errorSummary;
    // RU-01.2.1 verify26 신규-B: an engine that refused to start wrote nothing to the
    // transcript — polling it only ends in a causeless "no completed answer". Fail with
    // the resume leg's envelope (verify25 신규-A), which the limit observer leaves alone.
    if (record?.outcome === 'error' && record.startupFailureReason) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        `engine refused to start (${record.startupFailureReason}): ${cause ?? 'no explanation from the engine'}`,
      );
    }
    if (ended.unfinished) {
      // An API error the turn ended on still names itself: the limit
      // auto-resume classifies that notice, not this envelope.
      const latest = await harvestLatestTurn(this.transcriptPathFor(sessionId), prompt);
      if (!latest.ok && latest.apiError !== undefined) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
          `spawned turn ended in an API error: ${latest.apiError}`,
        );
      }
      throw await this.noAnswerError(
        `spawned turn on session ${sessionId} ended without a turn-ending result (${cause ?? 'background work may still be running'}) — its reply so far is not an answer`,
        turnStartedAt,
      );
    }

    // Harvest from the transcript — the source of truth for a detached turn.
    for (let i = 0; i < HARVEST_RETRIES; i++) {
      const harvested = await harvestLatestTurn(this.transcriptPathFor(sessionId), prompt);
      if (harvested.ok) return { sessionId, response: harvested.response };
      if (harvested.apiError !== undefined) {
        // RU-14 2nd-pass #1: the detached turn ended on an API error — fail
        // now with the engine's notice instead of polling for an answer.
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
          `spawned turn ended in an API error: ${harvested.apiError}`,
        );
      }
      await sleep(HARVEST_RETRY_MS);
    }
    throw await this.noAnswerError(
      `spawned turn settled but no completed answer in transcript for session ${sessionId}${cause ? ` (${cause})` : ''}`,
      turnStartedAt,
    );
  }

  // -------------------------------------------------- existing session (resume)

  private async sendResumeTurn(
    sessionId: string,
    prompt: string,
    args: EngineSendArgs,
    hold: (sessionId: string) => void,
  ): Promise<EngineTurnResult> {
    const turnStartedAt = Date.now();
    const abortController = new AbortController();
    const { stream, emit } = await this.claimSession(sessionId, abortController, args, hold);
    const textBlocks: { id?: string; text: string }[] = [];
    let resolvedSessionId = sessionId;
    let acceptedSettled: Promise<void> | null = null;
    let acceptedError: unknown = null;
    let engineError: string | null = null;
    let turnResponse: { isError?: boolean; content?: string; startupFailure?: { reason: string; message: string } } | undefined;
    // The MCP recorder's turn end — also on a throw, which no callback sees (#9).
    let finishMcpTurn: (() => void) | undefined;
    // RU-14.3 v2 #6: from the claim on, every step runs inside the try whose
    // finally ends the claimed stream — a setup step that threw (a settings
    // read, the eviction) used to leave the stream registered, and the
    // session read as busy until a restart.
    try {
      // The Claude leg drives the engine directly (no chat:send resolves the provider), so
      // the stream names its engine here, as the Codex leg does — a screen joining this turn
      // learns the engine from the join answers (RU-01.2.1 v2 verify49 신규-A).
      stream.provider = 'claude';
      // 2026-10: approval-path wiring for the RESUME leg. The spawn leg rides
      // handleChatSend's own canUseTool; here the ChatService is driven
      // directly, so the runner installs the shared headless approval callback
      // (permission card to session viewers, park/settle back to the host).
      // In force from the claim on (SR-A v2 #2): a card the evicted engine's
      // follow-up raises during the wait below parks on this stream, and it is
      // this step's human wait like any other.
      if (args.onApprovalRequest) {
        stream.onPermissionPark = (requestId) => args.onApprovalRequest?.(sessionId, requestId);
      }
      if (args.onApprovalSettled) {
        stream.onPermissionSettle = (requestId) => args.onApprovalSettled?.(sessionId, requestId);
      }
      // Story 58.2: an unattended instance's resume turn (e.g. after a restart)
      // auto-denies instead of parking — the flag the spawn leg carries too.
      stream.unattended = args.unattended === true;
      stream.denyApprovals = this.deniesApprovals(args);
      // This turn appends to the transcript from a one-shot engine. A resident
      // engine parked on the session (the spawn turn's, or the user's last
      // chat) holds the conversation in memory and would not see these turns —
      // the next chat send would answer from that stale memory and fork the
      // history. Evict it now: the stream is claimed, so no send can park a new
      // one in between, and the next chat send resumes fresh from disk.
      // SR-A v2 #3: not while that engine is still producing a detached
      // follow-up (a background task's completion) — closing it would drop
      // the answer and leave the transcript mid-turn. The claim keeps new
      // sends out, so the wait only covers what the engine began on its own.
      await evictResidentEngine(sessionId, { afterGeneration: abortController.signal });
      this.throwIfAborted(args.abortSignal);
      // Story 66.4 (QA REL-002): this turn's own lines start when its engine does, not at the
      // claim — the follow-up waited out above wrote its answer after the claim. The history
      // a read of this stream places (the hydration below, a join's) stops at stream.startedAt,
      // so it moves here and that answer counts as a prior turn — as a fork's rekey moves it
      // once the history copy is done (rekeyStream).
      stream.startedAt = Date.now();
      // After a restart (or once every viewer left) the buffer is new and
      // empty — load the prior turns so a viewer joining mid-turn sees them.
      await hydrateSessionBuffer(sessionId, this.opts.projectSlug);

      // RU-14.3 v2 #2: the turn's Claude settings, resolved per turn the way
      // a chat send resolves them — the model / effort chain (an explicit
      // engine model first, then the conversation's pick, the project, the
      // global default), thinking, auto-compaction and the advanced
      // preferences. This leg used to send none of them.
      const settings = await resolveClaudeTurnSettings({
        projectSlug: this.opts.projectSlug,
        sessionId,
        workingDirectory: this.opts.workingDirectory,
        ...(this.opts.model ? { model: this.opts.model } : {}),
      });
      const chatService = new ChatService({
        workingDirectory: this.opts.workingDirectory,
        permissionMode: await this.resolveTurnMode(args),
        autoCompactEnabled: settings.autoCompactEnabled,
      });
      stream.chatService = chatService;
      const canUseTool = createRunnerCanUseTool(stream, emit);

      // Resume-path 'sent' anchor discipline (Story 52.5, Task 1.2 — 52.1 QA
      // handover): the host's onAccepted appends the sent record SYNCHRONOUSLY
      // in its call frame, so invoking the callback here puts the record on
      // disk before any later stream progress runs. What the old
      // `void Promise.resolve(...)` shape lost was the FAILURE path — a disk
      // error became an unhandled rejection. The settlement is captured and
      // awaited before this turn returns; a failure aborts the attempt and
      // surfaces as the defined engine error.
      const { callbacks, finishTurn } = buildStreamCallbacks(
        {
          emit,
          stream,
          isResuming: true,
          initialSessionId: sessionId,
          rekeyStream: (sid) => rekeyStream(stream, sid),
          broadcastStreamChange,
          notificationService: {
            shouldNotify: () => false,
            notifyComplete: () => {},
            notifyError: () => {},
          },
          // RU-14.3 v2 #9: this turn's tool calls are recorded like a chat send's.
          ...this.mcpRecordingFor(stream, abortController),
        },
        {
          onSessionIdResolved: (sid) => {
            resolvedSessionId = sid;
            const onAcceptedFailed = (err: unknown) => {
              // sent-anchor persistence failed — a defined error path, not an
              // unhandled rejection: stop the attempt and report it below.
              acceptedError = err;
              abortController.abort();
            };
            try {
              // Invoked SYNCHRONOUSLY — the host's synchronous append runs in
              // this frame, before any later stream progress.
              acceptedSettled = Promise.resolve(args.onAccepted?.(sid))
                .then(() => undefined)
                .catch(onAcceptedFailed);
            } catch (err) {
              onAcceptedFailed(err);
            }
          },
          onTextChunkReceived: (chunk) => {
            collectTextBlock(textBlocks, chunk);
          },
        },
      );
      finishMcpTurn = finishTurn;
      callbacks.onError = (error) => {
        engineError = error instanceof Error ? error.message : String(error);
      };

      const hammocMcp = this.hammocMcpFor(sessionId);
      // The claimed stream is the runner's: the turn-start event says so (RU-15.2 v2 verify24 신규-A).
      // It also says whether the turn runs on a model picked for the conversation, as the
      // chat-send funnel's does (RU-01.2.1 v2 verify54, #58).
      emit('user:message', {
        content: prompt,
        sessionId,
        timestamp: new Date().toISOString(),
        runnerTurn: stream.runnerTurn === true,
        modelPicked: settings.modelPicked,
      });
      turnResponse = await chatService.sendMessageWithCallbacks(
        prompt,
        callbacks,
        {
          ...settings.options,
          resume: sessionId,
          abortController,
          // RU-14 #5: plant the RUNNER's prompt uuid so the transcript's user
          // record carries it — the judge's primary matching basis. Without
          // this the judgment always fell to the content+occurrence fallback,
          // whose occurrence count misses non-runner turns (user steering on a
          // targeted pause, prior turns of a loaded session) and could harvest
          // the wrong turn's answer. The spawn path stays uuid-absent: a fresh
          // runner-created session has no non-runner turns to confuse the
          // fallback (steering cannot precede the first turn) — a fork's
          // copied history excepted, which its judgment leaves out (RU-14.3
          // v2 #3, forkCopiedUuids).
          ...(args.promptUuid ? { promptUuid: args.promptUuid } : {}),
          ...(hammocMcp ? { hammocMcp } : {}),
          // RU-14.3 v2 #10: an unattended query turn's engine has no shell tools — the
          // list the chat turn function gives the spawned first turn.
          ...(stream.unattended ? { disallowedTools: [...UNATTENDED_DISALLOWED_TOOLS] } : {}),
        },
        // 2026-10: the approval callback — absent before this change, which
        // is why the resume leg could never park (54.1 harness measurement).
        canUseTool,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        // ISSUE-145 on this leg too: a question parked after the turn's
        // background work defers the engine's 2h hold expiry, which would
        // otherwise settle it as a deny nobody made and end the turn with no
        // answer (seen 2026-10-12 on a usage-limit auto-resume turn).
        () => stream.pendingPermissions.size > 0,
      );
    } catch (err) {
      // A host stop rides the conversation's Stop path (RU-14.3 v2 #12) and
      // raises its flag — but it is the host's, not the conversation's.
      this.throwIfAborted(args.abortSignal);
      // A Stop from the conversation can end the turn with a throw (a hard stop).
      if (stream.userInterrupted) throw turnStoppedError(resolvedSessionId);
      throw err;
    } finally {
      finishMcpTurn?.();
      // Story 59.2 (AC5): steers the turn dropped unexecuted go back to their
      // sender (the chat-turn path's steer:dropped, ahead of the turn-end
      // messages) and their interjection causes leave this run's pause
      // request — before the answer below is handed to the runner.
      // RU-01.1.1 verify17 #16: a steer the engine took and this turn, ending on a
      // reply, never answered gets the chat path's turn error card. English, like
      // this leg's finalizeStream below — the leg has no screen language.
      const unansweredTakenSteers = turnResponse && !turnResponse.isError && engineError === null
        && !abortController.signal.aborted && !args.abortSignal?.aborted && !stream.userInterrupted
        ? stream.chatService?.lastTurnUnansweredSteers ?? 0
        : 0;
      reportDroppedSteers(stream, unansweredTakenSteers, 'en');
      await finalizeStream(resolvedSessionId, 'en', stream, resumeTurnEnd(abortController.signal, turnResponse, engineError)).catch(() => undefined);
      // The browser turn end's index update (chat:send finally mirror), as the codex leg
      // below does: without it the list keeps this conversation's pre-turn message count
      // and activity until a person's chat turn rewrites the entry (RU-09.1.2 v2 #51). It
      // re-reads the transcript, so a turn that sent nothing rewrites the same values.
      void sessionService.updateSessionIndex(this.opts.projectSlug, resolvedSessionId).catch((err) => {
        log.warn(`Failed to update session index: project=${this.opts.projectSlug} session=${resolvedSessionId}`, err);
      });
    }
    // Sent-anchor settlement must precede this turn's return (Task 1.2): the
    // record's disk arrival happened synchronously in the callback frame, but
    // an async onAccepted (or a disk failure) settles here, ordered ahead of
    // any further progress on this call.
    if (acceptedSettled) await acceptedSettled;
    if (acceptedError) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        `sent-anchor persistence failed: ${acceptedError instanceof Error ? acceptedError.message : String(acceptedError)}`,
      );
    }
    // Stopped by the host (RU-14.3 v2 #12 — an interrupt, so the turn ends
    // normally) or from its conversation (the chat Stop, `hammoc_session_stop`):
    // the interrupt's result reads as an API error and the text streamed so
    // far as an answer, but it is neither.
    this.throwIfAborted(args.abortSignal);
    if (stream.userInterrupted) throw turnStoppedError(resolvedSessionId);
    if (engineError) {
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, engineError);
    }
    // RU-14 2nd-pass #1: an API-error turn (usage limit, overload, billing)
    // ends WITHOUT throwing and without onError — the stream handler returns
    // an isError response carrying the engine's notice text. Treating it as a
    // normal answer persisted "You've hit your limit…" as the call's result
    // and replayed it from cache forever. It is a failure after acceptance.
    // RU-01.2.1 verify25 신규-A: the engine refusing to start (a broken config file, a
    // refused org config) is not an API error and has no body — the run's error pause
    // names the engine's own explanation. Its own envelope: the limit observer must
    // not read it as a limit notice (a broken file does not heal with time).
    if (turnResponse?.isError && turnResponse.startupFailure) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        `engine refused to start (${turnResponse.startupFailure.reason}): ${turnResponse.startupFailure.message}`,
      );
    }
    if (turnResponse?.isError) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        `engine turn ended in an API error: ${turnResponse.content || 'unknown'}`,
      );
    }
    // RU-14 9th pass: the stream can also end WITHOUT a turn-ending result —
    // a LEDGER hold that expired with the engine still reporting running work,
    // or the engine dying mid-hold (a tracker-only grace expiry is NOT this:
    // its held result is final) — and then hands back the last INTERMEDIATE
    // text as if it were the answer
    // (in the chat UI a poller picks up the rest; nothing does for a script,
    // and a recorded answer replays forever). Only the stream can tell: an
    // interim "working on it in the background" reply ends its transcript
    // record exactly like a final one.
    if (stream.chatService?.lastTurnUnfinished) {
      throw await this.noAnswerError(
        `resume turn on session ${resolvedSessionId} ended without a turn-ending result (background work may still be running) — its reply so far is not an answer`,
        turnStartedAt,
      );
    }
    const streamed = joinAnswerBlocks(textBlocks.map((b) => b.text));
    if (streamed.length > 0) return { sessionId: resolvedSessionId, response: streamed };
    const harvested = await harvestLatestTurn(this.transcriptPathFor(resolvedSessionId), prompt);
    if (harvested.ok) return { sessionId: resolvedSessionId, response: harvested.response };
    throw await this.noAnswerError(`resume turn produced no answer for session ${resolvedSessionId}`, turnStartedAt);
  }

  // ------------------------------------------------- codex branch (Story 55.3)

  /** Availability gate passed for this engine instance (SM Decision 5): the
   * two-check status probe runs before the FIRST codex turn, then the
   * positive answer is kept — a mid-run uninstall surfaces as the turn's own
   * engine failure, exactly like the queue's segment engine. */
  private codexAvailable = false;

  private async ensureCodexAvailable(): Promise<void> {
    if (this.codexAvailable) return;
    assertCodexAvailability(await codexCliService.getStatus());
    this.codexAvailable = true;
  }

  /** Live 44.3 chain read per turn (the queue buildChatOptions discipline —
   * a settings change applies from the next turn; no caching). */
  private codexDefaults() {
    return projectService.getEffectiveCodexDefaults(this.opts.workingDirectory);
  }

  private async codexRolloutPathFor(sessionId: string): Promise<string | null> {
    return sessionService.getCodexRolloutPath(this.opts.projectSlug, sessionId);
  }

  /** Harvest-loop variant (RU-14 14th-pass #7): the locator now THROWS when
   * the rollout store could not be read (absence unproven). For the judgment
   * path that must surface as JUDGMENT_INDETERMINATE, but a HARVEST poll
   * simply retries — a transient read failure is this iteration's miss. */
  private async locateRolloutOrNull(sessionId: string): Promise<string | null> {
    try {
      return await this.codexRolloutPathFor(sessionId);
    } catch {
      return null;
    }
  }

  /**
   * NEW codex session: the 44.2/44.3 spawn path (`spawnSessionTurn` with
   * `provider: 'codex'` + the resolved defaults chain, policy axes as
   * resolved). Codex does not honor a server-issued id — spawnSessionTurn
   * itself polls the birth-rekey and returns the REAL threadId, which is the
   * acceptance signal = the contractual 'sent' anchor (52.5 role, unchanged).
   * The answer is harvested from the ROLLOUT (the codex source of truth for a
   * detached turn — the Claude path's transcript-harvest analogue).
   */
  private async sendCodexSpawnTurn(
    prompt: string,
    args: EngineSendArgs,
    hold: (sessionId: string) => void,
  ): Promise<EngineTurnResult> {
    const turnStartedAt = Date.now();
    await this.ensureCodexAvailable();
    const defaults = codexDefaultsForRunLevel(await this.codexDefaults(), args.runLevel);
    const spawnPromise = spawnSessionTurn({
      ...buildCodexSpawnRequest({
        prompt,
        workingDirectory: this.opts.workingDirectory,
        projectSlug: this.opts.projectSlug,
        defaults,
      }),
      // Claude vocabulary, required by the entry point's type; the codex
      // spawn path drops it by design (44.2) — any value is discarded, so
      // the fail-closed floor is passed rather than resolving one.
      permissionMode: this.permissionMode ?? 'dontAsk',
      runnerTurn: true,
      // 2026-10: the chain's approval policy can ask — a parked approval
      // reaches the host exactly as on the Claude spawn leg (handleChatSend's
      // canUseTool bridges codex approvals too).
      ...(args.onApprovalRequest ? { onPermissionPark: args.onApprovalRequest } : {}),
      ...(args.onApprovalSettled ? { onPermissionSettle: args.onApprovalSettled } : {}),
      ...(this.deniesApprovals(args) ? { denyApprovals: true } : {}),
      // RU-14 verify #2: wait the runner's own bound for the real thread id
      // (see CODEX_SPAWN_ID_WAIT_MS) — a slow boot must not become the
      // unjudgeable delivery-unknown state.
      forkIdTimeoutMs: CODEX_SPAWN_ID_WAIT_MS,
    });
    // The extended wait must stay abortable (RU-14 verify #2): the entry
    // point's poll does not observe our signal, so race it — an abort here
    // is host-caused (never resent, never recorded — the hostAborted
    // discipline). The detached turn is NOT ours to abandon, though
    // (2nd verify 신규-A): before the race, an abort during the id wait was
    // honored once the id surfaced (waitForTurnEnd → stop). After leaving
    // the race, that stop duty moves onto the spawn promise itself — an id
    // that surfaces late still gets its turn stopped.
    let abandoned = false;
    void spawnPromise.then(
      (late) => {
        if (abandoned && late.ok) late.turn.stop();
      },
      () => undefined,
    );
    const spawned = await Promise.race([
      spawnPromise,
      new Promise<never>((_, reject) => {
        const leave = () => {
          abandoned = true;
          reject(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'turn aborted by host policy'));
        };
        if (args.abortSignal?.aborted) {
          leave();
          return;
        }
        args.abortSignal?.addEventListener('abort', leave);
      }),
    ]);
    if (!spawned.ok) {
      if (spawned.kind === 'id-timeout') {
        // RU-14 14th-pass #2 (+ verify): the detached turn may STILL be
        // starting — its real threadId never surfaced even within the
        // extended bound. That is "delivery unknown", not "not delivered":
        // a pre-acceptance ENGINE_ERROR would auto-resend and run the same
        // prompt twice. The defined code makes the host error-pause, and
        // the RESUME is the deliberate human decision to resend: with no
        // thread id on record there is nothing the recovery ladder can
        // judge, so the message says so instead of promising a judgment.
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.ENGINE_DELIVERY_UNKNOWN,
          'codex spawn did not surface its thread id within the wait bound — the turn may still be running detached, and no id was recorded, so RESUMING WILL SEND THIS PROMPT AGAIN. Before resuming, check the session list for a new codex session holding this work; abort the instance instead if it already ran.',
        );
      }
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        `codex spawnSessionTurn failed: ${'message' in spawned ? spawned.message : spawned.kind}`,
      );
    }
    const sessionId = spawned.sessionId;
    hold(sessionId);
    try {
      await args.onAccepted?.(sessionId);
    } catch (err) {
      // Same rule as the Claude spawn (RU-14 4th-pass #17): the detached turn
      // is already running — stop it before failing the attempt.
      spawned.turn.stop();
      throw err;
    }

    const ended = await this.waitForTurnEnd(spawned.turn, args.abortSignal);
    if (ended.stopped) throw turnStoppedError(sessionId);

    // Rollout harvest with the same patience as the Claude transcript loop —
    // the completed answer bar stays the 52.5 task_complete evidence.
    for (let i = 0; i < HARVEST_RETRIES; i++) {
      const rolloutPath = await this.locateRolloutOrNull(sessionId);
      if (rolloutPath) {
        const harvested = await harvestLatestCodexTurn(rolloutPath, sessionId, prompt);
        if (harvested.ok) return { sessionId, response: harvested.response };
        if (harvested.apiError !== undefined) throw codexTurnApiError(harvested.apiError);
      }
      await sleep(HARVEST_RETRY_MS);
    }
    throw await this.noAnswerError(
      `codex spawned turn settled but no completed answer in rollout for session ${sessionId}`,
      turnStartedAt,
    );
  }

  /**
   * Resume turn on an EXISTING codex session: the queue runner's segment-
   * engine precedent — `createChatEngine('codex', …)` on the shared headless
   * skeleton (headless stream + common callback builder). Claude-only signals
   * are feature-detected away on this branch: no promptUuid planting (codex
   * has no carrier — judgment stays content+occurrence, SM Decision 3), no
   * lastTurnUnfinished (Claude-only optional member, and codex's
   * turn.completed boundary has no pending-background gap by contract).
   */
  private async sendCodexResumeTurn(
    sessionId: string,
    prompt: string,
    args: EngineSendArgs,
    hold: (sessionId: string) => void,
  ): Promise<EngineTurnResult> {
    const turnStartedAt = Date.now();
    await this.ensureCodexAvailable();
    const abortController = new AbortController();
    const { stream, emit } = await this.claimSession(sessionId, abortController, args, hold);
    const textBlocks: { id?: string; text: string }[] = [];
    let resolvedSessionId = sessionId;
    let acceptedSettled: Promise<void> | null = null;
    let acceptedError: unknown = null;
    let engineError: string | null = null;
    let turnResponse: { isError?: boolean; content?: string } | undefined;
    // The MCP recorder's turn end — also on a throw, which no callback sees (#9).
    let finishMcpTurn: (() => void) | undefined;
    let sent = false;
    // RU-14.3 v2 #6: from the claim on, every step runs inside the try whose
    // finally ends the claimed stream — the settings read below used to run
    // before it, and its failure left the stream registered and the session
    // read as busy until a restart.
    try {
      stream.provider = 'codex';
      // After a restart (or once every viewer left) the buffer is new and
      // empty — load the prior turns so a viewer joining mid-turn sees them.
      await hydrateSessionBuffer(sessionId, this.opts.projectSlug);

      const engine = createChatEngine('codex', 'sdk', {
        workingDirectory: this.opts.workingDirectory,
        // Claude axis — the codex engine ignores it (44.2); keep the
        // fail-closed floor rather than resolving a mode it never reads.
        permissionMode: this.permissionMode ?? 'dontAsk',
      });
      stream.chatService = engine;
      // 2026-10: approval-path wiring, the Claude resume leg's mirror — the
      // codex engine bridges its approval requests through canUseTool, which
      // without this callback answered every request with a deny.
      if (args.onApprovalRequest) {
        stream.onPermissionPark = (requestId) => args.onApprovalRequest?.(sessionId, requestId);
      }
      if (args.onApprovalSettled) {
        stream.onPermissionSettle = (requestId) => args.onApprovalSettled?.(sessionId, requestId);
      }
      stream.denyApprovals = this.deniesApprovals(args);
      const canUseTool = createRunnerCanUseTool(stream, emit);

      // Sent-anchor discipline — identical to the Claude resume path (52.5):
      // the acceptance callback runs synchronously in the resolution frame and
      // its settlement is awaited before this turn returns.
      const { callbacks, finishTurn } = buildStreamCallbacks(
        {
          emit,
          stream,
          provider: 'codex',
          isResuming: true,
          initialSessionId: sessionId,
          rekeyStream: (sid) => rekeyStream(stream, sid),
          broadcastStreamChange,
          notificationService: {
            shouldNotify: () => false,
            notifyComplete: () => {},
            notifyError: () => {},
          },
          // RU-14.3 v2 #9: this turn's tool calls are recorded like a chat send's.
          ...this.mcpRecordingFor(stream, abortController),
        },
        {
          onSessionIdResolved: (sid) => {
            resolvedSessionId = sid;
            const onAcceptedFailed = (err: unknown) => {
              acceptedError = err;
              abortController.abort();
            };
            try {
              acceptedSettled = Promise.resolve(args.onAccepted?.(sid))
                .then(() => undefined)
                .catch(onAcceptedFailed);
            } catch (err) {
              onAcceptedFailed(err);
            }
          },
          onTextChunkReceived: (chunk) => {
            collectTextBlock(textBlocks, chunk);
          },
        },
      );
      finishMcpTurn = finishTurn;
      callbacks.onError = (error) => {
        engineError = error instanceof Error ? error.message : String(error);
      };
      // ISSUE-161: the prompt's turn id → the host's record, so crash recovery
      // finds this turn by id instead of by its text (a user typing the same
      // text would otherwise shift the occurrence count). A ② nudge is not the
      // original prompt's turn — content mode stays for it.
      if (args.mode !== 'continue' && args.onTurnStarted) {
        const onTurnStarted = args.onTurnStarted;
        callbacks.onTurnStarted = (turnId) => onTurnStarted(resolvedSessionId, turnId);
      }

      const chatOptions = buildCodexResumeOptions({
        sessionId,
        abortController,
        defaults: codexDefaultsForRunLevel(await this.codexDefaults(), args.runLevel),
        hammocMcp: this.hammocMcpFor(sessionId),
      });
      // An axis the project chain leaves empty runs on the conversation's pick, as the
      // Claude leg does (BS-46) — empty would read as "Default" and drop it (RU-08 v2
      // verify48 신규-A).
      const pick = await resolveCodexModelEffort({
        projectSlug: this.opts.projectSlug, sessionId, isResuming: true,
        model: chatOptions.model, effort: chatOptions.codexEffort,
      });
      if (pick.model) chatOptions.model = pick.model;
      if (pick.effort) chatOptions.codexEffort = pick.effort;
      // The policies this turn runs under — the child-permission cap a Hammoc
      // tool call derives (getSessionPermissionMode), recorded as handleChatSend
      // records them for its codex turns.
      stream.codexApprovalPolicy = chatOptions.codexApprovalPolicy;
      stream.codexSandboxPolicy = chatOptions.codexSandboxPolicy;
      // The run level's policy is the instance's, not the conversation's: the
      // record and the broadcast keep the policy the conversation had (RU-01.2.1
      // v2 verify5 runner — the Claude leg never persists a runner turn's mode, #21).
      const conversationPolicy = await codexConversationPolicy(this.opts.projectSlug, sessionId, this.opts.workingDirectory);
      const onSessionInit = callbacks.onSessionInit;
      callbacks.onSessionInit = (sid, turnMetadata) => {
        const metadata = withConversationCodexPolicy(turnMetadata, conversationPolicy);
        if (metadata?.codexSettings) {
          // Best effort, like browser turns: a record that cannot reach disk is
          // parked for the turn-end write below.
          void sessionService.upsertCodexSessionEntry(
            this.opts.projectSlug, sid, prompt, chatOptions.model, chatOptions.codexEffort,
            chatOptions.codexServiceTier, metadata.codexSettings,
          ).catch((err) => {
            log.warn(`Failed to upsert codex session entry: project=${this.opts.projectSlug} session=${sid}`, err);
          });
        }
        onSessionInit?.(sid, metadata);
      };
      sent = true;
      // The claimed stream is the runner's: the turn-start event says so (RU-15.2 v2 verify24 신규-A).
      emit('user:message', { content: prompt, sessionId, timestamp: new Date().toISOString(), runnerTurn: stream.runnerTurn === true });
      turnResponse = await engine.sendMessageWithCallbacks(
        prompt,
        callbacks,
        // Codex options ride the queue segment's minimal assembly: universal
        // core + the 44.3 chain (policy axes as resolved) — no Claude
        // vocabulary (model/effort/promptUuid) on this branch.
        chatOptions,
        canUseTool,
      );
    } catch (err) {
      // A host stop rides the conversation's Stop path too (RU-14.3 v2 #12).
      this.throwIfAborted(args.abortSignal);
      // A Stop from the conversation aborts a codex turn — it may end in a throw.
      if (stream.userInterrupted) throw turnStoppedError(resolvedSessionId);
      throw err;
    } finally {
      finishMcpTurn?.();
      await finalizeStream(resolvedSessionId, 'en', stream, resumeTurnEnd(abortController.signal, turnResponse, engineError)).catch(() => undefined);
      // The browser turn end's record update (chat:send finally mirror): +1
      // for the reply, fresh modified — and the write that lands a record
      // the init upsert could only park. Only for a turn that was sent.
      if (sent) {
        void sessionService.updateCodexSessionTurnEnd(this.opts.projectSlug, resolvedSessionId).catch((err) => {
          log.warn(`Failed to update codex session record: project=${this.opts.projectSlug} session=${resolvedSessionId}`, err);
        });
      }
    }
    if (acceptedSettled) await acceptedSettled;
    if (acceptedError) {
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.ENGINE_ERROR,
        `sent-anchor persistence failed: ${acceptedError instanceof Error ? acceptedError.message : String(acceptedError)}`,
      );
    }
    // Stopped by the host or from its conversation — the Claude resume leg's
    // rule: neither its error nor the text streamed so far is the answer.
    this.throwIfAborted(args.abortSignal);
    if (stream.userInterrupted) throw turnStoppedError(resolvedSessionId);
    if (engineError) {
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, engineError);
    }
    if (turnResponse?.isError) throw codexTurnApiError(turnResponse.content ?? 'unknown');
    // RU-14 14th-pass #3: the judge and the spawn/recovery harvests fix "the
    // answer" from the rollout; the resume path must return the SAME value,
    // or a call's recorded result depends on whether it ran live or was
    // crash-recovered (a 결정성 경계 breach). Since RU-14.3 v2 verify12
    // 신규-A (owner Q67 ⓐ) that value is every agent message block of the
    // turn — commentary written around a tool call included, as on the
    // Claude legs — joined by the shared block rule. Rollout harvest is
    // primary (same patience as the spawn path); the streamed blocks (split
    // by itemId, same rule) survive only as the last-resort fallback for a
    // rollout that never becomes locatable — the lesser failure vs returning
    // nothing.
    for (let i = 0; i < HARVEST_RETRIES; i++) {
      const rolloutPath = await this.locateRolloutOrNull(resolvedSessionId);
      if (rolloutPath) {
        const harvested = await harvestLatestCodexTurn(rolloutPath, resolvedSessionId, prompt);
        if (harvested.ok) return { sessionId: resolvedSessionId, response: harvested.response };
        if (harvested.apiError !== undefined) throw codexTurnApiError(harvested.apiError);
      }
      await sleep(HARVEST_RETRY_MS);
    }
    const streamed = joinAnswerBlocks(textBlocks.map((b) => b.text));
    if (streamed.length > 0) return { sessionId: resolvedSessionId, response: streamed };
    throw await this.noAnswerError(`codex resume turn produced no answer for session ${resolvedSessionId}`, turnStartedAt);
  }

  // ------------------------------------------------------------------- judge

  async judge(args: {
    sessionId: string;
    prompt: string;
    occurrence: number;
    promptUuid: string;
    uuidAuthoritative?: boolean;
    sessionReleased?: boolean;
    engine?: string;
    turnId?: string;
    forkOriginSessionId?: string;
  }): Promise<RecoveryJudgment> {
    // RU-14.3 v2 #4: a crashed server's engine may still be running this
    // very turn — mid tool call its transcript is silent, so the quiet wait
    // below cannot tell it from a stopped turn. The boot's orphan cleanup
    // kills it first (both platforms, by the engine record).
    await orphanCleanupSettled();
    // Story 55.3: a codex session judges over its ROLLOUT via the 52.5 judge
    // — by the recorded turn id when the attempt has one (ISSUE-161), else
    // content+occurrence (a requery attempt records none) — with the same
    // pre-judgment quiet wait the Claude transcript gets.
    if (args.engine === 'codex') {
      // A locator failure (rollout store unreadable — absence unproven)
      // propagates: the host folds it into JUDGMENT_INDETERMINATE (52.5
      // AC6), never into a grounded ① (RU-14 14th-pass #7).
      const rolloutPath = await this.codexRolloutPathFor(args.sessionId);
      if (rolloutPath && !args.sessionReleased) await this.waitForQuietTranscript(rolloutPath);
      return judgeCodexSession({
        rolloutPath,
        sessionId: args.sessionId,
        prompt: args.prompt,
        occurrence: args.occurrence,
        ...(args.turnId !== undefined ? { turnId: args.turnId } : {}),
        // RU-14 14th-pass #5: the Claude judge's #24 rule, ported — a prior
        // ② recovery's completed nudge turn is harvested instead of
        // re-nudging. Safe unconditionally: only the runner's own nudges
        // for this very instruction match (see the judge's anchor rule).
        continuationPrompt: runnerNudgesFor(args.prompt),
      });
    }
    if (!args.sessionReleased) await this.waitForQuietTranscript(this.transcriptPathFor(args.sessionId));
    // RU-14.3 v2 #3: a fork's first turn is found by content — the history it
    // copied from the origin (same uuids) is no candidate.
    const copiedUuids =
      args.forkOriginSessionId !== undefined
        ? await forkCopiedUuids(this.transcriptPathFor(args.forkOriginSessionId))
        : undefined;
    return judgeFromTranscript({
      transcriptPath: this.transcriptPathFor(args.sessionId),
      prompt: args.prompt,
      occurrence: args.occurrence,
      promptUuid: args.promptUuid,
      uuidAuthoritative: args.uuidAuthoritative,
      ...(copiedUuids ? { copiedUuids } : {}),
      // RU-14 #24: if a prior ② recovery already fired the nudge and it
      // completed, harvest it instead of re-nudging. Passing the nudges
      // unconditionally is safe — only the runner's own nudges for this very
      // instruction match (see the judge's anchor rule).
      continuationPrompt: runnerNudgesFor(args.prompt),
    });
  }

  // -------------------------------------------------------------------- misc

  /** RU-14 7th-pass #3 — see TRANSCRIPT_QUIET_MS. An orphaned turn from a
   * crashed server can still be writing this transcript; a session this
   * process is streaming is ours and would be judged mid-turn. Either way
   * the judgment waits until the writing has stopped. */
  private async waitForQuietTranscript(transcriptPath: string): Promise<void> {
    const quietMs = this.opts.transcriptQuietMs ?? TRANSCRIPT_QUIET_MS;
    const capMs = this.opts.transcriptQuietCapMs ?? TRANSCRIPT_QUIET_CAP_MS;
    const started = Date.now();
    for (;;) {
      let modified: number;
      try {
        modified = statSync(transcriptPath).mtimeMs;
      } catch {
        return; // absent — nothing is writing it
      }
      const quietFor = Date.now() - modified;
      if (quietFor >= quietMs) return;
      if (Date.now() - started >= capMs) {
        throw new ScriptRunnerError(
          SCRIPT_RUNNER_ERRORS.SESSION_STILL_ACTIVE,
          `the session transcript is still being written (last write ${Math.round(quietFor)}ms ago after waiting ${capMs}ms) — another process may still be driving this session; resume again once it has stopped`,
        );
      }
      await sleep(Math.min(1000, Math.max(20, quietMs - quietFor)));
    }
  }

  /**
   * Claim the session's next turn for a resume leg (ISSUE-161): the free
   * check, the stream registration and the hold happen in one synchronous
   * step — no user send or queued turn can slip in between. Polls while the
   * session is busy or a queued turn goes first.
   */
  private async claimSession(
    sessionId: string,
    abortController: AbortController,
    args: EngineSendArgs,
    hold: (sessionId: string) => void,
  ): Promise<NonNullable<ReturnType<typeof claimRunnerTurn>>> {
    for (;;) {
      // RU-14 3rd-pass #16: the host may have aborted during the last poll —
      // an 'abort' listener added after it would never fire, launching a turn
      // nothing can stop.
      this.throwIfAborted(args.abortSignal);
      const claimed = claimRunnerTurn(sessionId, abortController, this.opts.projectSlug);
      if (claimed) {
        hold(sessionId);
        // A stop like the spawn leg's (RU-14.3 v2 #12): the conversation's Stop
        // path — viewers told, parked cards settled, the stop flag the ledger
        // reads as stopped, then an interrupt on a live SDK engine (the engine
        // writes its partial answer and the interrupt line) or an abort of this
        // controller when no engine is up yet (codex: always). Aborting the
        // controller outright closed a Claude engine before it wrote anything.
        // The leg reads the host signal itself after the turn (throwIfAborted),
        // ahead of that stop flag: a host stop is no stop from the conversation.
        args.abortSignal?.addEventListener('abort', () => stopRunningStream(claimed.stream));
        return claimed;
      }
      await sleep(SETTLE_POLL_MS);
    }
  }

  /** Wait for THIS spawned turn to end (ISSUE-161 — never "the session goes
   * quiet", which a user turn after it would keep from happening). A host
   * abort stops this turn only; the session's queued messages stay. */
  private waitForTurnEnd(turn: SpawnedTurn, abortSignal?: AbortSignal): Promise<{ unfinished: boolean; stopped?: boolean; serverClosing?: boolean }> {
    if (!abortSignal) return turn.ended;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        turn.stop();
        reject(new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'turn aborted by host policy'));
      };
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
      turn.ended.then(
        (ended) => {
          abortSignal.removeEventListener('abort', onAbort);
          resolve(ended);
        },
        reject,
      );
    });
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new ScriptRunnerError(SCRIPT_RUNNER_ERRORS.ENGINE_ERROR, 'turn aborted by host policy');
    }
  }
}
