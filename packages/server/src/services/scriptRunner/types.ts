/**
 * HammocScript runner — shared types (Story 52.1).
 *
 * The runner is an internal server subsystem with zero user surface (Epic 52
 * hard constraint 1). Call identity, the persistent checkpoint records, the
 * engine port, and the host↔container IPC shapes all live here.
 *
 * Algorithms are inherited from the 51.3 spike (algorithm-level port, bodies
 * rewritten — Epic 52 hard constraint 5); the spike tree stays untouched as
 * the regression baseline and is never imported.
 */

import type { DiskSpaceWait, RunnerInterjectionSource, RunnerTurnSlotWait } from '@hammoc/shared';

/**
 * Call identity = (instance, logical branch path, per-path sequence).
 * Source line numbers are NEVER identity (contract §호출 식별) — AC7 pins
 * this with the comment/whitespace-edit test.
 */
export interface CallKey {
  /** 'main' for the sequential trunk, `${parent}.p<N>b<I>` per parallel argument position. */
  path: string;
  /** Per-path prompt() sequence number (0-based). */
  seq: number;
}

/**
 * Checkpoint records — appended as JSONL (synchronous writes), latest record
 * per (path, seq) wins. The on-disk format/path/version decision is AC2 of
 * Story 52.1 and is written into the execution contract document
 * (docs/architecture/23-hammocscript-execution-contract.md §영속 실행 기록).
 */
export type CheckpointRecord = RecordOrigin & (
  | {
      /** Script source snapshot, appended at every start/resume — history and
       * debugging material, never a compatibility gate (contract §편집 후 재개). */
      type: 'source';
      source: string;
      recordedAt: string;
    }
  | {
      type: 'session-created';
      path: string;
      seq: number;
      sessionId: string;
      /** Actual fork origin, fixed when the new conversation is acquired. */
      parentSessionId?: string;
      /** The acquisition REQUEST as call content (RU-14 2nd-pass #6): 'create'
       * | 'fork'. Replay compares it like a prompt's text — an edited request
       * diverges the path instead of silently reusing the old session.
       * Absent on pre-fix records: tolerated as matching. */
      request?: string;
      /** Written at a first prompt's acceptance (RU-14 8th pass): the
       * session materializes an acquisition made EARLIER — a deferred
       * session() or the fresh-restart recovery's re-creation — so the
       * entry keeps that call's position. Absent = this record is the
       * acquisition. */
      materialized?: true;
    }
  | {
      type: 'session-loaded';
      path: string;
      seq: number;
      sessionId: string;
      /** 'id:<id>' | 'name:<name>' — see session-created.request. */
      request?: string;
    }
  | {
      /** Acquisition POSITION of a deferred session (RU-14 3rd-pass #1). An
       * SDK session materializes at its first prompt's acceptance, so its
       * session-created record lands AFTER that prompt's intent — a
       * divergence at that prompt would then mask the session itself and the
       * next resume would silently switch to a fresh, context-less session.
       * This placeholder, written when session() runs, carries the true
       * position; the later session-created inherits it. */
      type: 'session-deferred';
      path: string;
      seq: number;
      request?: string;
    }
  | {
      /** Written BEFORE the engine send — the recovery premise (51.3 measured). */
      type: 'intent';
      path: string;
      seq: number;
      sessionId: string | null;
      prompt: string;
      promptUuid: string;
      /** The attempt was a ② continue nudge (RU-14 4th-pass #9). If it dies
       * before the nudge lands, the ORIGINAL turn is still interrupted — the
       * next recovery continues again instead of resending the original.
       * Absent = a normal send. */
      continuation?: boolean;
      /** Acquisition position (`path#seq`) of the handle the call went
       * through (RU-14 4th-pass) — the target when `sessionId` is still null
       * (handle not materialized yet). Absent on pre-fix records. */
      handle?: string;
      /** User records of this exact text the session's transcript already
       * held when the attempt went out (RU-14.1 v2 #1) — the original
       * attempt's count on a ② continuation. Recovery judges occurrence
       * `priorOccurrences + 1`: earlier same-text turns of the person, or of
       * an abandoned timeline, are counted where they really are. Absent =
       * the engine reported none (an authoritative prompt uuid carries the
       * judgment) or a pre-fix record — the count of this runner's own
       * completions stands in. */
      priorOccurrences?: number;
    }
  | {
      type: 'sent';
      path: string;
      seq: number;
      sessionId: string;
      promptUuid: string;
      /** Codex: the engine turn the prompt opened (ISSUE-161) — written as a
       * SECOND 'sent' record once the engine reports it; the recovery judge's
       * primary key over prompt text + occurrence. */
      turnId?: string;
    }
  | {
      type: 'completed';
      path: string;
      seq: number;
      sessionId: string;
      prompt: string;
      response: string;
      promptUuid: string;
    }
  | {
      /** Child-instance spawn record (Story 52.3). The CALL CONTENT for
       * prefix matching is (scriptName + serialized args) — an edit that
       * changes either diverges the path and spawns fresh (latest wins). The
       * child instance id lets a restarted parent REATTACH to an unfinished
       * child instead of re-spawning. */
      type: 'child-spawned';
      path: string;
      seq: number;
      childInstanceId: string;
      scriptName: string;
      args: unknown;
    }
  | {
      /** A run born in a conversation this tree holds (2026-10-09 owner
       * decision — RU-05 #8's child-routing alternative): an MCP spawn from
       * inside a held conversation joins the tree as a member instead of
       * becoming a lineage-free root. Not a script call — no (path, seq),
       * never replay-matched: it records the membership the cascades
       * (stop / pause / release), the end-of-tree join and the tree budget
       * walk read back after a restart. Charged one unit of the tree budget,
       * like a spawn. */
      type: 'child-adopted';
      childInstanceId: string;
      /** The held conversation whose turn launched it. */
      originSessionId: string;
      recordedAt: string;
    }
  | {
      /** Path divergence marker (RU-14 verdict #1): appended the moment a
       * call's content mismatches its recorded counterpart. On load, records
       * for this path between the diverged-against record and this marker are
       * MASKED — without the marker the divergence verdict lived only in
       * memory, and a second resume replayed pre-edit responses from the
       * abandoned generation's leftover records. `kind` names which record
       * family the mismatch was found in ('prompt' → completed, 'child' →
       * child-spawned, 'call-failed' → a recorded failure). Parallel
       * branches the abandoned timeline opened after the diverged-against
       * record are masked whole (RU-14 4th-pass #3 — see branch-opened). */
      type: 'path-diverged';
      path: string;
      /** Which call family the mismatch was found in — locates the
       * diverged-against record; masking then applies to EVERY family on the
       * path from that record's log position on (RU-14 2nd-pass #5). */
      kind: 'prompt' | 'child' | 'session' | 'file' | 'release' | 'bind' | 'call-failed';
      seq: number;
      /** What the diverging generation had ALREADY judged on the path
       * (RU-14 8th pass), per call family: seqs below the count — replayed,
       * recovered or run fresh — are its timeline and stay; everything else
       * the path held is abandoned. Absent on older markers (fallback: the
       * diverged-against record's log position). */
      keep?: Partial<Record<'prompt' | 'child' | 'session' | 'file' | 'release' | 'bind', number>>;
      /** Parallel branches of the path that generation had opened (or
       * replayed) by then — independent siblings, kept whole. */
      branches?: string[];
    }
  | {
      /** Terminal failure of an engine attempt that was DELIVERED to the
       * script (RU-14 verdict #11, redesigned 2nd-pass #2). Without it, a
       * failure the script CAUGHT left only intent/sent behind, so a later
       * replay re-judged the call and could turn the failure into a success —
       * silently changing the control flow the script already took. Replay
       * re-throws it. If the script let it escape uncaught (its path never
       * progressed before the script ended on an error), a
       * call-failed-retracted record withdraws it so resume retries the call
       * through the recovery ladder. Host-caused failures (abort/error-pause
       * cutting the turn) and ones dropped under a pending pause are never
       * recorded.
       *
       * RU-14 4th-pass #10: the same rule covers the other external-state
       * judgments — `op` names the family ('session' acquisition, 'child'
       * run(), 'file' readProjectFile; absent = prompt) and `prompt` then
       * holds that call's content (acquisition request, run name+args,
       * relPath). */
      type: 'call-failed';
      op?: 'session' | 'child' | 'file' | 'release';
      path: string;
      seq: number;
      prompt: string;
      /** prompt family: the target session the failure answered (4th-pass
       * #6) — replay compares it like the completed record's. Absent on
       * pre-fix records: tolerated as matching. */
      sessionId?: string | null;
      /** prompt family: see intent.handle. */
      handle?: string;
      code: string;
      message: string;
    }
  | {
      /** Withdraws a call-failed record (RU-14 2nd-pass #2): written when the
       * script ended on an UNCAUGHT error while that failure was still the
       * last thing on its path — the failure was never caught, so resume
       * must retry the call via the recovery ladder instead of replaying the
       * failure forever. */
      type: 'call-failed-retracted';
      /** Family of the withdrawn failure (4th-pass #10); absent = prompt. */
      op?: 'session' | 'child' | 'file' | 'release';
      path: string;
      seq: number;
    }
  | {
      /** Where a parallel() opened its branches (RU-14 4th-pass #3) — branch
       * paths `${path}.p${index}b${i}` for i < count. A divergence marker
       * masks, whole, every branch of the diverged path opened AFTER the
       * diverged-against record: that branch belongs to the abandoned
       * timeline even if the new timeline stopped before re-opening it.
       * Written on first opening and whenever the parent has diverged; a
       * replayed opening keeps its recorded position. */
      type: 'branch-opened';
      path: string;
      index: number;
      count: number;
      /** Opened under a parent that had diverged: indexing drops everything
       * these branches recorded before this point. */
      parentDiverged?: boolean;
    }
  | {
      /** A name binding THIS instance made (RU-14 2nd-pass #20). saveAs is
       * re-executed on replay; with this record a replayed saveAs that this
       * instance already performed does not re-bind — another instance's
       * later rebinding of the same name survives our resume. */
      type: 'session-saved';
      name: string;
      sessionId: string;
      /** Call site of the saveAs (RU-14.1 v2 #2): the binding replays by its
       * position like every call, so an edit that diverges the path before
       * it binds the name again. Absent on pre-fix records — those replay
       * by their (name, session) count. */
      path?: string;
      seq?: number;
    }
  | {
      /** User-side session hand-back (RU-14 verdict #6). The script's own
       * release() replays by re-execution, but a USER release previously left
       * no trace — a resume replay re-owned the session and revived the dead
       * handle. Not path-keyed: it kills every acquisition of this session
       * recorded BEFORE it in the log; a later re-acquisition is live
       * (2nd-pass #9 — compared by log position). */
      type: 'session-user-released';
      sessionId: string;
      recordedAt: string;
    }
  | {
      /** The script's own release() (RU-14 7th pass) — a call like any other:
       * identified by (path, seq), matched on replay by the handle it
       * released (`handle` = that handle's acquisition position + its
       * session, `path#seq|sessionId`), masked when
       * its path diverges. A replayed acquisition whose release still
       * replays later is not re-locked (the script handed the session away —
       * a new holder may have it); the handle takes the lock only if the
       * replayed timeline drives the session for real before that release. */
      type: 'session-released';
      path: string;
      seq: number;
      handle: string;
      sessionId: string | null;
    }
  | {
      /** A message reached the conversation while this prompt call was in
       * flight (Story 59.1 — ISSUE-166 detail 1): the attempt that started
       * before this record may answer a mixed instruction, so its completion
       * is never delivered — recovery asks again in the same conversation. */
      type: 'interjected-step';
      path: string;
      seq: number;
      sessionId: string;
      /** The message that interjected (one cause per message). */
      causeId: string;
      recordedAt: string;
      /** Who sent it and how (Story 59.3, display only) — absent on records
       * written before 59.3 (read as "no cause information"). */
      source?: RunnerInterjectionSource;
    }
  | {
      /** A completion already recorded but not yet delivered to the script
       * when a message reached its conversation (Story 59.1): the recorded
       * answer is withdrawn — recovery asks again, like interjected-step. */
      type: 'answer-invalidated';
      path: string;
      seq: number;
      sessionId: string;
      causeId: string;
      recordedAt: string;
      /** As interjected-step (Story 59.3). */
      source?: RunnerInterjectionSource;
    }
  | {
      /** The run's "stopped by an interjection, waiting for a person" hold
       * (Story 59.1 — detail 8), on or off. Persisted only here, never in
       * meta: meta's mtime is the auto-resume pause episode. Latest wins. */
      type: 'interjection-hold';
      on: boolean;
      recordedAt: string;
      reason?: 'human-resume' | 'human-cancel-pause' | 'causes-cleared';
    }
  | DeterminismRecord
);

/**
 * Who made a call or a recorded value (RU-14.2 v2 verify10·verify11 신규-A):
 * `timer` = the timer flow — code descending from a timeout/interval callback
 * the script body set, named by the isolate (stable across a resume) — not
 * the body's own flow. Carried by the isolate's op / determinism /
 * parallelOpen messages and kept on the record that starts (or fails) that
 * call or holds that value — absent = the body (and every record written
 * before this field existed). The replay frontier (`replayCounts`) is counted
 * per flow: how often a callback ran while the body waited on a call depends
 * on the first run's clock, which a replay does not reproduce, so the body's
 * share never waits for it — while a flow a callback drives replays its own.
 * `true` = written before flows were named (2026-11-29 builds): counted for
 * no flow. `elapsed` (verify12·verify13 신규-A) = the isolate's script
 * clock (ms since the script started — virtual time + real time, never
 * behind a real timer's delay) when the call or value was made — bounds how
 * far a resume replays the flow on its own record (`replayElapsed`); a named
 * record without it (2026-11-29 builds — those carried a fire count, `fire`,
 * no longer read) is counted for no flow either. Never part of call
 * identity or matching.
 */
export interface RecordOrigin {
  timer?: string | true;
  elapsed?: number;
}

/**
 * Determinism-log record (contract §결정성 경계). Story 52.1 defined the
 * record shape; kind 'child-result' is in live use since Story 52.3 — the
 * parent's host-side completion watch appends it at the child's settlement
 * point (외부 상태 확정 원칙), and parent replay returns it without
 * re-running the child. Since Story 52.4 the remaining kinds are live too:
 * 'time'/'random' are recorded by the script isolate's global wrapping (value =
 * the number the wrapped call produced) and replayed from the start
 * message's preload; 'project-file' is recorded by the readProjectFile host
 * op (value = { relPath, content } — the WHOLE content, contract ⓐ-3) and
 * replayed as the op response. Matching is (kind, path, seq) latest-wins
 * with a per-path counter per kind, independent of prompt-cache divergence
 * (52.4 SM Decision 2). Session resolution/creation results are NOT a kind
 * here: the session-created/session-loaded records already carry that axis
 * (and are in live use since 52.1).
 */
export interface DeterminismRecord {
  type: 'determinism';
  /** 'perf' = performance.now() — its own counter since RU-14 7th-pass #7
   * (it shared 'time' with Date.now, so an edit removing one call handed an
   * epoch value to the other clock). */
  kind: 'time' | 'perf' | 'random' | 'bytes' | 'child-result' | 'project-file';
  path: string;
  seq: number;
  value: unknown;
  /** kind 'child-result' only (RU-14 verdict #8): which child produced this
   * value. A late completion watch from a superseded (diverged-away) child
   * must not pair its result with the CURRENT spawn at the same (path, seq) —
   * indexing ignores a child-result whose child id contradicts the latest
   * spawn record. Absent on pre-fix records: tolerated as matching. */
  childInstanceId?: string;
  /** kind 'child-result' only (RU-14 2nd-pass #14): the child's own engine
   * sends (recursive — its children's are already folded in). The parent
   * charges them to its total-call budget when indexing the result, so the
   * budget bounds the WHOLE tree, not just the parent's own prompts. */
  sendsUsed?: number;
}

/** Recovery ladder verdict for a call with an unfinished record (contract §복구 판정). */
export type RecoveryJudgment =
  | { verdict: 'not-delivered'; evidence: JudgeEvidence } // ① resend original prompt
  | { verdict: 'interrupted'; evidence: JudgeEvidence } // ② continue same session
  | { verdict: 'completed'; response: string; evidence: JudgeEvidence }; // ③ harvest answer

export interface JudgeEvidence {
  transcriptFound: boolean;
  /** Occurrences of this exact prompt text among REAL user prompt records. */
  userRecordCount: number;
  /** Assistant records inside the matched turn (bounded by the next user prompt — 51.3 QA fix). */
  assistantInTurn: number;
  lastAssistantStop?: string | null;
  uuidFoundInTranscript?: boolean;
  detail?: string;
  /** A user prompt that is not the runner's own continue nudge follows the
   * matched turn (ISSUE-161): a bare "continue" would attach to that prompt,
   * so the ② recovery quotes the original instruction instead. */
  followedByOtherPrompt?: boolean;
  /** Someone else's message follows the judged anchor — the call's last
   * runner requery when one was sent, else its prompt (Story 59.1, AC9): a
   * user prompt that is no runner nudge, no task notification and no stop
   * marker, or a message the engine absorbed mid-turn. The answer may mix
   * it in, so the host asks again instead of delivering it. */
  interjectedAfter?: boolean;
  /** Such a message was absorbed INSIDE the anchor's turn (before it ended)
   * — the answer itself may carry it; one after the turn ended does not. */
  interjectedInTurn?: boolean;
}

export interface EngineSendArgs {
  /** null = create a new session on this first turn (SDK sessions materialize then). */
  sessionId: string | null;
  prompt: string;
  /** Per-call request identifier minted by the runner. 52.5 CONFIRMED (AC1 /
   * SM Decision 1): this UUID is the PRIMARY BASIS OF JUDGMENT (transcript
   * matching — 51.3 measured it round-trips as the user record's `uuid`), and
   * it is NOT the sent anchor. The sent anchor is the engine ACCEPTANCE
   * signal (onAccepted) — the same signal retry rule ⑵ judges by, and the
   * earliest trustworthy "engine took it" record. Two roles, not competitors. */
  promptUuid: string;
  /** 'continue' = recovery ② — resume the same session and continue the interrupted turn. */
  mode?: 'normal' | 'continue';
  /** With 'continue': other prompts follow the interrupted turn, so the nudge
   * must quote `prompt` rather than point at "my previous instruction". */
  quoteOriginal?: boolean;
  /** Host-enforced timeout aborts the attempt through this signal. */
  abortSignal?: AbortSignal;
  /** Fires when the engine has accepted the request (session id known) — the
   * contractual 'sent' anchor (52.5 confirmed — see promptUuid above). */
  onAccepted?: (sessionId: string) => void | Promise<void>;
  /** Fires on first turn progress. */
  onProgress?: () => void | Promise<void>;
  /** Session engine axis (Story 55.3): the provider this turn's session runs
   * on — fixed at acquisition (engine option on creation, resolved provider on
   * id/name loads). Absent = the pre-55.3 Claude path, which keeps the mock
   * engine and every existing checkpoint working unchanged. */
  engine?: string;
  /** Session permission-mode axis (2026-10 unattended-mode change): the mode
   * the script fixed at acquisition (`session({ permissionMode })`). Absent =
   * the adapter resolves the project's EFFECTIVE mode per turn (project
   * override > global preference > Ask) — the runner is the fourth consumer
   * of that chain (chat-send fallback / schedule / limit-auto-resume). */
  permissionMode?: string;
  /** Instance-level permission ceiling (MCP-originated spawns): the calling
   * session's mode at spawn time, persisted in instance meta. The adapter
   * must never run a turn WIDER than this — the 40.2 one-way valve extended
   * to the runner. A screen launch carries the person's confirmed run level;
   * absent = no ceiling. */
  permissionModeCeiling?: string;
  /** Story 58.2 unattended instance (hammoc_project_ask): the adapter marks
   * the turn's stream so both approval callbacks auto-deny where they would
   * park. Absent = attended — the pre-58.2 path, unchanged. */
  unattended?: boolean;
  /** Run level ('auto' | 'bypassPermissions'): the run never waits for a
   * tool approval. An unpinned Claude turn runs in this mode with approval
   * requests auto-denied instead of parked; a Codex turn runs with approval
   * `never` and the level's sandbox. Questions still park. Absent = a
   * pre-run-level instance — the project's effective setting, unchanged. */
  runLevel?: string;
  /** A turn PARKED on a human response (tool approval / AskUserQuestion /
   * plan approval). The host registers the request with the ownership
   * hooks — making contract ③'s approval-response exception reachable — and
   * pauses the turn-timeout clock while at least one request is parked. */
  onApprovalRequest?: (sessionId: string, requestId: string) => void;
  /** The parked request was answered (or settled by an abort) — the host
   * consumes the wait state and re-arms the turn-timeout clock. */
  onApprovalSettled?: (sessionId: string, requestId: string) => void;
  /** The engine reported the id of the turn this prompt opened (Codex only —
   * ISSUE-161); the host records it for the recovery judge. */
  onTurnStarted?: (sessionId: string, turnId: string) => void;
  /** Story 61.12: the first turn of a DEFERRED fork (`forkSession` answered
   * null) — the new session is made from `originSessionId` by this turn, its
   * copy ending at `atMessageUuid` (an assistant message of the origin;
   * absent = the origin's latest point). Rides only a send whose `sessionId`
   * is null. */
  fork?: { originSessionId: string; atMessageUuid?: string };
}

export interface EngineTurnResult {
  sessionId: string;
  response: string;
}

/**
 * Engine port (SM Decision 3 — two layers):
 *  - product adapter (productEngine.ts) drives the EXISTING headless-stream
 *    entry points, so transcripts land in the real session store;
 *  - test adapter (mockEngine.ts) is deterministic and free, and carries the
 *    whole vitest suite.
 */
export interface ScriptEngine {
  readonly name: string;
  /** Turns actually sent to the engine (cache replays don't count). */
  callCount: number;
  /** Return null to defer session creation to the first prompt (SDK behavior). */
  createSession(): Promise<string | null>;
  /**
   * OPTIONAL fork (Story 52.3, ⓐ-1): issue a NEW session that inherits the
   * origin session's context. Branch start context defaults to an EMPTY
   * session — fork is the explicit opt-in. An engine without this method is
   * explicitly non-supporting: session({ fork }) fails with the defined
   * FORK_UNSUPPORTED error.
   *
   * Story 61.12: `atMessageUuid` is the fork point (`session({ fork, at })`).
   * null = the fork is made by the first prompt, like createSession's null —
   * the product engine forks with the screen's chat:send fork, whose new id
   * exists only once that turn starts; the first send then carries
   * `EngineSendArgs.fork`. The mock answers an id at once (both are the
   * contract). An engine refuses a fork it cannot make honestly with
   * FORK_UNSUPPORTED.
   */
  forkSession?(originSessionId: string, opts?: { atMessageUuid?: string }): Promise<string | null>;
  send(args: EngineSendArgs): Promise<EngineTurnResult>;
  /**
   * OPTIONAL (ISSUE-161): wait until the session is free for the runner's
   * next turn — no turn on it, none queued to go first — or until `giveUp()`
   * turns true. The host waits HERE, before taking a global turn slot, so a
   * long user turn never holds a slot other instances need.
   */
  waitForSessionTurn?(sessionId: string, giveUp: () => boolean): Promise<void>;
  /**
   * OPTIONAL (2026-10-11): wait while a volume the run writes to is below the
   * critical disk-space threshold — a turn on a full disk loses lines of its
   * conversation record — or until `giveUp()` turns true. `onWaiting`
   * reports the volumes waited on while waiting, then `[]` once when the wait
   * that reported ends. Called first, before waitForSessionTurn, for every
   * fresh turn.
   */
  waitForDiskSpace?(giveUp: () => boolean, onWaiting: (volumes: DiskSpaceWait[]) => void): Promise<void>;
  /**
   * OPTIONAL (RU-14.1 v2 #1): how many user records of exactly `prompt` the
   * session's transcript holds right now — counted by the same rule the
   * judge matches content with. Asked right before a send whose turn the
   * judge would find by text and occurrence (no prompt uuid lands in that
   * engine's transcript); `undefined` = the send carries an authoritative
   * uuid, nothing to count. A transcript that cannot be read rejects — the
   * prompt is not sent on a guessed count.
   */
  promptOccurrences?(args: { sessionId: string; prompt: string; engine?: string }): Promise<number | undefined>;
  /** Transcript-based recovery judgment for a call whose completed record is
   * missing. A judgment that CANNOT be made (unreadable transcript, unknown
   * format, evidence exhausted) rejects with the defined
   * JUDGMENT_INDETERMINATE error — never a guessed verdict (Story 52.5, AC6). */
  judge(args: {
    sessionId: string;
    prompt: string;
    /** Which occurrence of this exact prompt text this call should be (1-based). */
    occurrence: number;
    /** Absent = UUID-absent (content-only) judgment — the CLI-class mode (Story 52.5, AC3). */
    promptUuid?: string;
    /** True when the send PLANTED promptUuid into the transcript (RU-14
     * 2nd-pass #11 — the product resume path). A planted UUID missing from
     * the transcript then means "not delivered"; the content fallback (which
     * could match an older identical turn) is skipped. */
    uuidAuthoritative?: boolean;
    /** The handle's session was released to the user (RU-14 11th pass): the
     * transcript may be in use — do not wait for it to fall quiet; harvest
     * a completed answer if there is one, otherwise report as-is. */
    sessionReleased?: boolean;
    /** Session engine axis (Story 55.3) — see EngineSendArgs.engine. The
     * product judge routes a codex session to the rollout judge
     * (content+occurrence mode); absent = the Claude transcript judge. */
    engine?: string;
    /** Codex: the recorded turn id (ISSUE-161) — matched before content. */
    turnId?: string;
    /** RU-14.3 v2 #3: the attempt is a fork's first turn, judged by content
     * (no uuid planted) — its transcript opens with the history copied from
     * this origin session, whose same-text turns are not this call's. */
    forkOriginSessionId?: string;
  }): Promise<RecoveryJudgment>;
}

/**
 * Structured trace instrumentation (Story 52.6, AC2 — SM Decision 3).
 *
 * Unlike `ScriptRunner.events` (free-string diagnostics for tests, never a
 * contract), sink entries are a TYPED surface: the host calls the sink at its
 * instrumentation points (session resolution, call settlement, auto-resend,
 * child spawn, name save) and a consumer — today the dry-run collector
 * (dryRun.ts), later the hub epic's render pipeline — assembles them into an
 * execution tree. Absent sink = zero-cost no-op.
 */
export interface TraceSessionEntry {
  path: string;
  seq: number;
  action: 'created' | 'loaded' | 'forked' | 'replayed';
  sessionId: string;
  parentSessionId?: string;
}

export interface TraceCallEntry {
  path: string;
  seq: number;
  prompt: string;
  status: 'completed' | 'failed';
  /** Present on completed calls (cache/fresh/recovered-*), and 'cache' on a
   * failure replayed from the record. */
  outcome?: CallOutcome;
  response?: string;
  /** Defined error code — present on failed calls. */
  errorCode?: string;
}

export interface TraceChildSpawnEntry {
  path: string;
  seq: number;
  scriptName: string;
  args: unknown;
  childInstanceId: string;
}

export interface TraceSink {
  session(entry: TraceSessionEntry): void;
  call(entry: TraceCallEntry): void;
  /** One automatic resend happened for the call at (path, seq). */
  callResend(entry: { path: string; seq: number }): void;
  childSpawn(entry: TraceChildSpawnEntry): void;
  sessionSaved(entry: { name: string; sessionId: string }): void;
  /** One `api.log()` line. `seq` counts the logs of `path` since the container
   * started, so a resume's replay re-emits the same (path, seq) keys. */
  log(entry: TraceLogEntry): void;
  /** The script runs again from the top (first start or a resume — called
   * on the container's first message that proves the script runs): the
   * replay re-emits every node that still holds. The consumer must NOT drop
   * the existing tree here — a run interrupted mid-replay would lose what it
   * had not re-emitted yet — but mark it not-yet-reached; scriptEnded()
   * removes what this run never reached. `sourceFingerprint` identifies the
   * source this container runs — a record ("a container ran", which source),
   * never a condition. */
  generation(sourceFingerprint: string): void;
  /** The script ENDED on its own (returned, or threw out of its body): every
   * node it reached was emitted, so a node of an earlier timeline it never
   * reached (a log line of a catch block that did not recur, a call an edit
   * removed, anything past a divergence) is removed now. Never called for an
   * interrupted run (pause, abort, a dying container). */
  scriptEnded(): void;
  /** The isolate reported where each live path is (sent just before each
   * host call) — progress only, nothing to record. */
  executionSites?(sites: ExecutionSite[]): void;
  /** The volumes the instance's next turn waits on for disk space changed
   * (`[]` = no longer waiting) — progress only, nothing to record; the
   * runner's `waitingForDisk` is the live source. */
  diskWait?(volumes: DiskSpaceWait[]): void;
  /** Whether the instance's next turn waits in line for a server-wide turn
   * slot changed (`null` = no longer waiting; RU-14.1 v2 #13) — progress
   * only, nothing to record; the runner's `waitingForTurnSlot` is the live
   * source. */
  slotWait?(wait: RunnerTurnSlotWait | null): void;
  /** The instance came to a stop an interjection holds (Story 59.3): a held
   * pause landed, a held run error-paused, or a stopped run took the hold.
   * Once per hold span, never for a restored stop — the hub's "stopped by an
   * interjection" notice. */
  interjectionStop?(): void;
}

export interface TraceLogEntry {
  path: string;
  seq: number;
  /** Already capped at SCRIPT_LOG_LINE_MAX_CHARS by the host. */
  message: string;
  truncated?: boolean;
}

export type CallOutcome =
  | 'cache' // replayed from the checkpoint — engine untouched
  | 'fresh' // normal new execution
  | 'recovered-resend' // ladder ①
  | 'recovered-continue' // ladder ②
  | 'recovered-harvest'; // ladder ③

export interface CallOutcomeRecord {
  key: string; // `${path}:${seq}`
  prompt: string;
  outcome: CallOutcome;
}

/** Where the script is on one live logical path (the hub's RunnerExecSite —
 * same shape): the statement whose api call went out last, and the loops
 * around it on their current iteration, outermost first. */
export interface ExecutionSite {
  path: string;
  line: number;
  endLine: number;
  loops: Array<{ line: number; count: number; total?: number }>;
}

/** IPC: container → host (structured-clone over child_process channel).
 * sessionRelease (RU-14 7th pass) and sessionSaveAs (RU-14.1 v2 #2) are
 * replay-identified calls too: call site's path + a per-path counter. */
export type ContainerToHost = RecordOrigin & (
  | {
      type: 'op';
      id: number;
      op: 'sessionOpen';
      path: string;
      seq: number;
      requestedId?: string;
      requestedName?: string;
      /** Fork origin (Story 52.3, ⓐ-1): the ref of the handle whose session
       * the new one inherits context from. Absent = empty session (default). */
      forkFromRef?: number;
      /** Engine choice for a NEW session (Story 55.3) — carried verbatim from
       * the script; the HOST validates (vocabulary 'claude' | 'codex', no
       * combination with id/name/fork). Typed loose because the isolate only
       * transports what the script passed. */
      engine?: unknown;
      /** Permission mode for the session's turns (2026-10 unattended-mode
       * change) — carried verbatim from the script; the HOST validates
       * (Claude permission-mode vocabulary, Claude sessions only, never
       * wider than the instance's ceiling). Typed loose: the isolate only
       * transports what the script passed. */
      permissionMode?: unknown;
      /** Fork point (Story 61.12 — `session({ fork, at })`): the origin's
       * message id the copy ends at. Carried verbatim; the HOST validates
       * (a non-empty string, only together with fork). */
      at?: unknown;
    }
  | { type: 'op'; id: number; op: 'prompt'; path: string; seq: number; ref: number; text: string }
  | { type: 'op'; id: number; op: 'sessionSaveAs'; ref: number; path: string; seq: number; name: string }
  /** A replay-identified call since RU-14 7th pass: call site's path + the
   * per-path release counter. */
  | { type: 'op'; id: number; op: 'sessionRelease'; ref: number; path: string; seq: number }
  | {
      /** Saved-script call (Story 52.3). args are container-validated plain
       * JSON data BEFORE this message exists — the IPC channel never carries a
       * silently-droppable value. Identity follows the prompt rule: call
       * site's path + per-path child counter. */
      type: 'op';
      id: number;
      op: 'runScript';
      path: string;
      seq: number;
      /** The script's own value, unchecked by the container — the host
       * validates it (verify RU-14.1 v2 #9). */
      name: unknown;
      args: unknown;
    }
  | {
      /** readProjectFile (Story 52.4, contract ⓐ-3) — an ASYNC host op, so
       * unlike time/random no preload is needed: replay returns the recorded
       * content as the op response (large file contents never bloat the
       * start message — SM Decision 3). Identity = call site's path +
       * per-path project-file counter. */
      type: 'op';
      id: number;
      op: 'readProjectFile';
      path: string;
      seq: number;
      relPath: string;
    }
  | {
      /** Fire-and-forget time/random record (Story 52.4, SM Decision 1).
       * Date.now()/Math.random() and kin are SYNCHRONOUS — an op round-trip
       * is structurally impossible, so the container returns the freshly
       * computed value immediately and posts this record message. IPC
       * message ordering + the host's synchronous append give the invariant
       * "a value's record hits disk before any later intent it influenced". */
      type: 'determinism';
      kind: 'time' | 'perf' | 'random' | 'bytes';
      path: string;
      seq: number;
      value: unknown;
    }
  | {
      /** Execution-site snapshot (2026-10 hub progress view), posted just
       * before each op: where every live logical path is. A readout only —
       * never recorded, never part of call identity. The host validates the
       * shape (typed loose: the isolate only transports). */
      type: 'site';
      sites: unknown;
    }
  | {
      /** Periodic container heartbeat (Story 52.4, AC6). CPU numbers are the
       * process.cpuUsage() DELTA since script start (boot/loader CPU is not
       * the script's), in microseconds. Heartbeat SILENCE while the host
       * expects beats = a blocked container event loop (synchronous runaway). */
      type: 'heartbeat';
      cpuUserMicros: number;
      cpuSystemMicros: number;
    }
  | {
      type: 'log';
      message: string;
      /** Logical path of the `api.log()` call. Absent on the container's own
       * diagnostics (unhandled rejection notes), which belong to no path and
       * never reach the trace. */
      path?: string;
    }
  | {
      /** A parallel() call opened its branches (RU-14 4th-pass #3) — posted
       * before any branch runs, so IPC order places it after every op its
       * parent path issued earlier. Branch paths are
       * `${path}.p${index}b${i}` for i < count. */
      type: 'parallelOpen';
      path: string;
      index: number;
      count: number;
    }
  | {
      /** A parallel() call settled (RU-14 6th-pass #3) — which branches
       * fulfilled. A fulfilled branch caught every failure delivered inside
       * it; this is the catch evidence a branch that returns right after its
       * catch gives no other way. */
      type: 'parallelSettled';
      path: string;
      index: number;
      count: number;
      fulfilled: number[];
    }
  | { type: 'done'; value: unknown }
  | {
      type: 'scriptError';
      code?: string;
      error: string;
      /** Op ids whose rejection is (part of) the escaping error — found on
       * the error, its cause chain, and parallel aggregates (RU-14 3rd-pass
       * #3). Lets the host retract exactly the failures the script did NOT
       * catch, instead of guessing from message timing. */
      escapedOpIds?: number[];
      /** 'run' = the script body was invoked and ended by throwing; 'compile'
       * (or absent — the container's own boot failure) = nothing ran. */
      phase?: 'compile' | 'run';
    }
);

/** IPC: host → container. Errors carry the defined-error code so the script's
 * try/catch can inspect it (contract ⓐ-2 — catching is `on_fail: continue`). */
export type HostToContainer =
  | {
      type: 'start';
      source: string;
      /** Invocation arguments for a CHILD instance's script (api.args) —
       * plain JSON data, persisted in the child's meta so a standalone child
       * resume replays with the same arguments (Story 52.3). */
      args?: unknown;
      /** Recorded time/random values for replay, keyed `${kind}:${path}:${seq}`
       * (Story 52.4, SM Decision 1 — preload is the only shape that keeps the
       * wrapped APIs synchronous). Misses compute fresh and record anew. */
      determinismPreload?: Record<string, unknown>;
      /** What the replay still holds per flow (RU-14.2 v2 #11): `flow key →
       * { prompt | session | child | projectFile | release | bind | parallel |
       * time | perf | random | bytes → recorded count }`, the flow key being
       * the path for its body and `path|flow` for a timer flow on it
       * (verify10·verify11 신규-A, see RecordOrigin). A timer set while its
       * flow's counters are still below these ran out in the first run — the
       * isolate fires it on a virtual clock instead of waiting again. */
      replayCounts?: Record<string, Record<string, number>>;
      /** Per timer flow key (verify12·verify13 신규-A): the `elapsed` times
       * of the records counted in `replayCounts`, ascending — the replay
       * fires the flow virtually only up to the time of its next record. */
      replayElapsed?: Record<string, number[]>;
      /** Container heartbeat period (policy.ts default; tests inject). */
      heartbeatIntervalMs?: number;
    }
  | { type: 'opResult'; id: number; value?: unknown; error?: { code: string; message: string } }
  /** RU-14.2 v2 #11: a call on `path` is answered live (fresh, or a
   * reattached/recovered attempt) — that path and its ancestors leave the
   * virtual clock. Sent before that call's opResult. */
  | { type: 'pathLive'; path: string };

export type RunOutcome =
  | { status: 'completed'; value: unknown }
  | { status: 'paused' }
  | { status: 'error-paused'; reason: string }
  | { status: 'aborted' };
