/**
 * Codex rollout judge (Story 52.5, AC4 — SM Decision 4).
 *
 * Judges the recovery ladder over a Codex ROLLOUT file (the Codex session
 * store — not Claude JSONL). The existing parser is CONSUMED, never modified
 * (hard constraint 2 / AC4): `parseCodexRollout` supplies the content axis —
 * which user records are REAL prompts (its injected-wrapper filtering) and
 * the assistant answer texts.
 *
 * 52.5 rollout measurement (2026-09-25, real rollouts — win32, cli rollouts
 * of 2026-09-21/25):
 *  - turnId SURVIVES on disk: every `response_item` carries
 *    `internal_chat_message_metadata_passthrough.turn_id`, and the turn
 *    lifecycle is explicit as `event_msg:task_started` /
 *    `event_msg:task_complete` (with `last_agent_message` = the final agent
 *    answer, verified equal to the turn's last assistant record) /
 *    `event_msg:turn_aborted` — so turnId-primary judgment STANDS.
 *  - A turn holds MULTIPLE assistant records (intermediate progress
 *    reports), so "an assistant record exists" is NOT completion evidence —
 *    the Claude judge's stop_reason axis has `task_complete` as its Codex
 *    counterpart. This is why the turn-evidence scan below exists: the
 *    parser's HistoryMessage output intentionally carries no turn/lifecycle
 *    axis (it renders transcripts), and modifying it is forbidden — so the
 *    judge reads the rollout's turn EVENTS itself (new module-local code,
 *    Node built-ins; the existing parser stays the content authority).
 *  - Correlation rides the parser's PUBLIC id contract: message ids are
 *    `${sessionId}-ri-${ordinal+1}` ("position-independent id source"), so a
 *    parser message maps to its raw record's turn_id through the ordinal.
 *
 * Judgment-impossible (AC6): a rollout that cannot be read, or one whose
 * records carry no turn evidence (no ordinals / no passthrough turn_id / no
 * task events — e.g. a legacy format), rejects with the defined
 * JUDGMENT_INDETERMINATE error. Guessing ③ from assistant presence would
 * misread every mid-turn death as completion — "확신할 수 없으면 멈추고
 * 보이게 한다". An absent rollout file stays grounded ① (the record is
 * provably not there), mirroring the Claude judge's empty-transcript rule.
 *
 * SCOPE (AC5): this module makes the Codex JUDGE stand. Runner DRIVING of
 * Codex sessions stays a non-target — the product engine adapter is
 * Claude-headless only and a Codex adapter is outside this epic (52.3 fork
 * non-target precedent); the provider guard (hostRunner) enforces that.
 */
import { existsSync } from 'node:fs';
import readline from 'node:readline';
import type { HistoryMessage } from '@hammoc/shared';
import { isCodexTurnAbortedMarker, parseCodexRollout } from '../codexHistoryParser.js';
import { openRolloutStream } from '../codexRolloutFile.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import { joinAnswerBlocks } from './transcriptJudge.js';
import type { RecoveryJudgment } from './types.js';

export interface CodexJudgeArgs {
  rolloutPath: string;
  /** Codex threadId — the parser's message-id namespace. */
  sessionId: string;
  prompt: string;
  /** Which occurrence of this exact prompt text this call should be (1-based). */
  occurrence: number;
  /** The turn's app-server turnId, when the caller recorded one — the PRIMARY
   * matching basis (the Codex analogue of the SDK's prompt UUID). Absent =
   * content+occurrence fallback (the CLI-class mode). */
  turnId?: string;
  /** The runner's nudge forms for this call (RU-14 14th-pass #5 — the Claude
   * judge's rule, ported; Story 59.1): the call's LAST nudge after its turn
   * is the judged anchor — a completed one is harvested instead of firing
   * yet another, even after an original turn that completed — and no nudge
   * counts as someone else's message. Absent = no continue recovery. */
  continuationPrompt?: string | readonly string[];
}

/** Turn evidence harvested from the rollout's event records. */
interface TurnEvidence {
  /** ordinal → turn_id for response_item user/assistant message records. */
  messageTurnByOrdinal: Map<number, string>;
  taskStarted: Set<string>;
  /** turn_id → last_agent_message (null when the event carried none). */
  taskComplete: Map<string, string | null>;
  /** turn_id → the error its task_complete carried (SR-B v2 #26 / ISSUE-174):
   * a turn the engine ended on an error (usage limit, overload, a refused
   * request) still writes task_complete — with `error: { message,
   * codex_error_info }` and no last_agent_message (measured 2026-11-01 over
   * 2,040 local rollouts: no normal task_complete carries an `error` key, the
   * 22 error ones carry the object — usage_limit_exceeded, server_overloaded,
   * cyber_policy, a refused request). */
  taskCompleteError: Map<string, string>;
  turnAborted: Set<string>;
  /** Ordinals of the user-role stop rows (`<turn_aborted>`, codex 0.159.3 /
   * custom providers). The parser keeps them out of its messages — no one
   * wrote them — so the judge reads them here (RU-08 v2 #23). */
  stopRowOrdinals: number[];
  /** True when ANY turn evidence exists — its total absence marks a rollout
   * this judge cannot honestly read (legacy/unknown format). */
  hasEvidence: boolean;
  /** Line numbers of unparseable lines — a torn record may BE the missing
   * turn's evidence (5th-pass #9). Only damage PAST the last point the
   * missing record could follow matters (the Claude judge's 2nd-pass #17
   * rule): an old torn line must not make every later judgment indeterminate. */
  corruptLineNos: number[];
  /** Last line carrying any turn evidence. */
  lastEvidenceLine: number;
  /** File line of each message, by the ordinal the parser ids it with (11th
   * pass — corruption positions are LINE numbers; ordinals are not). */
  messageLineByOrdinal: Map<number, number>;
  /** turn_id → file line of its task_complete (Story 59.1: a message before
   * it was absorbed into that turn's answer). */
  taskCompleteLine: Map<string, number>;
}

interface RolloutEventLine {
  type?: string;
  ordinal?: number;
  payload?: {
    type?: string;
    role?: string;
    turn_id?: string;
    content?: Array<{ type?: string; text?: unknown }>;
    last_agent_message?: unknown;
    error?: unknown;
    internal_chat_message_metadata_passthrough?: { turn_id?: string };
  };
}

async function scanTurnEvidence(rolloutPath: string): Promise<TurnEvidence> {
  const evidence: TurnEvidence = {
    messageTurnByOrdinal: new Map(),
    taskStarted: new Set(),
    taskComplete: new Map(),
    taskCompleteError: new Map(),
    turnAborted: new Set(),
    stopRowOrdinals: [],
    hasEvidence: false,
    corruptLineNos: [],
    lastEvidenceLine: -1,
    messageLineByOrdinal: new Map(),
    taskCompleteLine: new Map(),
  };
  const stream = openRolloutStream(rolloutPath);
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let lineNo = -1;
    for await (const raw of rl) {
      lineNo++;
      if (!raw.trim()) continue;
      let line: RolloutEventLine;
      try {
        line = JSON.parse(raw) as RolloutEventLine;
      } catch {
        evidence.corruptLineNos.push(lineNo); // tolerated for reading, but it can hide a turn
        continue;
      }
      const p = line.payload;
      if (!p) continue;
      if (line.type === 'event_msg') {
        const turnId = typeof p.turn_id === 'string' ? p.turn_id : undefined;
        if (!turnId) continue;
        if (p.type === 'task_started') {
          evidence.taskStarted.add(turnId);
          evidence.hasEvidence = true;
          evidence.lastEvidenceLine = lineNo;
        } else if (p.type === 'task_complete') {
          evidence.taskComplete.set(
            turnId,
            typeof p.last_agent_message === 'string' ? p.last_agent_message : null,
          );
          evidence.taskCompleteLine.set(turnId, lineNo);
          const turnError = taskCompleteErrorText(p.error);
          if (turnError !== undefined) evidence.taskCompleteError.set(turnId, turnError);
          else evidence.taskCompleteError.delete(turnId);
          evidence.hasEvidence = true;
          evidence.lastEvidenceLine = lineNo;
        } else if (p.type === 'turn_aborted') {
          evidence.turnAborted.add(turnId);
          evidence.hasEvidence = true;
          evidence.lastEvidenceLine = lineNo;
        }
      } else if (line.type === 'response_item' && p.type === 'message') {
        const turnId = p.internal_chat_message_metadata_passthrough?.turn_id;
        if (typeof turnId !== 'string') continue;
        // The parser ids records by `ordinal` (modern rollouts) with a parsed-
        // line counter fallback — mirror that here so the correlation holds
        // for both (a legacy file without ordinals correlates by line count
        // only when the parser's counter and ours walk the same lines, which
        // task-event-bearing rollouts do not guarantee; those legacy files
        // land in the no-evidence rejection below anyway).
        const ordinal = typeof line.ordinal === 'number' ? line.ordinal : lineNo;
        if (p.role === 'user' && Array.isArray(p.content)) {
          const text = p.content
            .filter((b) => typeof b?.text === 'string' && (b.type === 'input_text' || b.type === 'output_text'))
            .map((b) => b.text as string)
            .join('\n');
          if (isCodexTurnAbortedMarker(text)) evidence.stopRowOrdinals.push(ordinal);
        }
        evidence.messageTurnByOrdinal.set(ordinal, turnId);
        evidence.messageLineByOrdinal.set(ordinal, lineNo);
        evidence.hasEvidence = true;
        evidence.lastEvidenceLine = lineNo;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return evidence;
}

/**
 * The error text a task_complete carried, or undefined for a turn that ended
 * normally. The engine's own message first (the limit's "try again at …"
 * notice), else its error code; an error with neither still names itself.
 */
function taskCompleteErrorText(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  if (typeof error === 'string') return error.trim() || 'API error';
  if (typeof error !== 'object') return 'API error';
  const { message, codex_error_info: info } = error as { message?: unknown; codex_error_info?: unknown };
  if (typeof message === 'string' && message.trim()) return message.trim();
  if (typeof info === 'string' && info.trim()) return info.trim();
  return 'API error';
}

/** ordinal encoded in the parser's public message id (`${sessionId}-ri-${ordinal+1}`). */
function ordinalOfMessageId(id: string): number | null {
  const m = /-ri-(\d+)$/.exec(id);
  return m ? Number(m[1]) - 1 : null;
}

/** turn_id of a parser message, through the ordinal→turn correlation. */
function messageTurnOf(message: HistoryMessage, evidence: TurnEvidence): string | undefined {
  const ordinal = ordinalOfMessageId(message.id);
  return ordinal !== null ? evidence.messageTurnByOrdinal.get(ordinal) : undefined;
}

/** Codex's stop row — `<turn_aborted>…</turn_aborted>`, recorded as a user
 * message when a turn is interrupted (measured 2026-10-12, codex 0.159.3) —
 * a stop, not someone's message: the Claude judge's stop-marker rule. It
 * still counts for `followedByOtherPrompt` (a stopped turn is resumed with
 * the quoted nudge, as on Claude). The parser keeps the row out of its
 * messages (RU-08 v2 #23) — one it still returns was confirmed as typed — so
 * the stop itself is read from `stopRowOrdinals`. */
const isTurnAbortedMarker = isCodexTurnAbortedMarker;

function indeterminate(detail: string): ScriptRunnerError {
  return new ScriptRunnerError(
    SCRIPT_RUNNER_ERRORS.JUDGMENT_INDETERMINATE,
    `codex rollout judgment impossible: ${detail}`,
  );
}

/** Content axis: REAL user prompts as the existing parser filters them. */
function promptMatches(messages: HistoryMessage[], prompt: string): HistoryMessage[] {
  return messages.filter((m) => m.type === 'user' && m.content === prompt);
}

/**
 * The user records of exactly `prompt` the rollout holds now (RU-14.1 v2
 * #1) — by the judge's own content rule, so the count taken before a send
 * and the occurrence judged after a crash agree on what one occurrence is.
 * An absent rollout holds none; an unreadable one rejects.
 */
export async function countCodexPromptOccurrences(rolloutPath: string, sessionId: string, prompt: string): Promise<number> {
  if (!existsSync(rolloutPath)) return 0;
  return promptMatches(await parseCodexRollout(rolloutPath, sessionId), prompt).length;
}

export async function judgeFromCodexRollout(args: CodexJudgeArgs): Promise<RecoveryJudgment> {
  return judgeRollout(args, {});
}

/**
 * The judgment plus the error the judged turn's task_complete carried (SR-B
 * v2 #26) — for the harvest, which fails such a turn with the engine's own
 * notice (the Claude harvest's `apiError` counterpart) instead of polling.
 */
export async function judgeCodexRolloutTurn(
  args: CodexJudgeArgs,
): Promise<{ judgment: RecoveryJudgment; turnError?: string }> {
  const out: { turnError?: string } = {};
  const judgment = await judgeRollout(args, out);
  return { judgment, ...out };
}

async function judgeRollout(args: CodexJudgeArgs, out: { turnError?: string }): Promise<RecoveryJudgment> {
  if (!existsSync(args.rolloutPath)) {
    // Absent rollout = the record is provably not there → grounded ①.
    return {
      verdict: 'not-delivered',
      evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 },
    };
  }

  let messages: HistoryMessage[];
  let evidence: TurnEvidence;
  try {
    messages = await parseCodexRollout(args.rolloutPath, args.sessionId);
    evidence = await scanTurnEvidence(args.rolloutPath);
  } catch (err) {
    throw indeterminate(
      `rollout unreadable at ${args.rolloutPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!evidence.hasEvidence) {
    // No turn lifecycle axis on disk — assistant PRESENCE is not completion
    // evidence (measured: turns hold intermediate assistant records), so no
    // honest ②/③ split exists. Stop visibly instead of guessing.
    throw indeterminate('no turn evidence in rollout (no task events / turn ids — unknown or legacy format)');
  }

  const contentMatches = promptMatches(messages, args.prompt);
  const base = {
    transcriptFound: true,
    userRecordCount: contentMatches.length,
    detail: args.turnId ? 'matched-by-turn-id' : 'codex-content-occurrence-mode',
  };

  // Resolve the target turn: turnId primary, content+occurrence fallback.
  // `matchedIdx` = the matched user record's position in `messages` — the
  // anchor for the nudge-harvest rule below (-1 = no user record to anchor).
  let turnId: string;
  let matchedIdx = -1;
  if (args.turnId) {
    const known =
      evidence.taskStarted.has(args.turnId) ||
      evidence.taskComplete.has(args.turnId) ||
      evidence.turnAborted.has(args.turnId) ||
      [...evidence.messageTurnByOrdinal.values()].includes(args.turnId);
    if (!known) {
      // A new turn follows every recorded one — only damage past the last
      // evidence line could hide it.
      const hiding = evidence.corruptLineNos.filter((n) => n > evidence.lastEvidenceLine).length;
      if (hiding > 0) {
        throw indeterminate(
          `turn ${args.turnId} not found and ${hiding} unparseable line(s) past the last turn could hold its records`,
        );
      }
      // The identified turn left no trace at all → not delivered (①).
      return { verdict: 'not-delivered', evidence: { ...base, assistantInTurn: 0 } };
    }
    turnId = args.turnId;
    // The turn's FIRST user record is the prompt that opened it — a message
    // steered into the running turn shares its id (Story 59.1) and must not
    // be taken for the anchor.
    matchedIdx = messages.findIndex((m) => m.type === 'user' && messageTurnOf(m, evidence) === turnId);
  } else {
    if (contentMatches.length < args.occurrence) {
      // The missing occurrence follows the last one found.
      const lastOrdinal = contentMatches.length > 0 ? ordinalOfMessageId(contentMatches[contentMatches.length - 1].id) : null;
      // Same axis on both sides (11th pass): the matched message's LINE.
      const after = lastOrdinal === null ? -1 : (evidence.messageLineByOrdinal.get(lastOrdinal) ?? -1);
      const hiding = evidence.corruptLineNos.filter((n) => n > after).length;
      if (hiding > 0) {
        throw indeterminate(
          `occurrence ${args.occurrence} not found and ${hiding} unparseable line(s) could hold its user record`,
        );
      }
      return { verdict: 'not-delivered', evidence: { ...base, assistantInTurn: 0 } };
    }
    const matched = contentMatches[args.occurrence - 1];
    const ordinal = ordinalOfMessageId(matched.id);
    const mapped = ordinal !== null ? evidence.messageTurnByOrdinal.get(ordinal) : undefined;
    if (!mapped) {
      throw indeterminate(
        `matched user record (occurrence ${args.occurrence}) carries no turn id — cannot anchor the turn`,
      );
    }
    turnId = mapped;
    matchedIdx = messages.indexOf(matched);
  }

  // Assistant records inside the matched turn (via the ordinal→turn map).
  const assistantsInTurn = messages.filter((m) => {
    if (m.type !== 'assistant') return false;
    const ordinal = ordinalOfMessageId(m.id);
    return ordinal !== null && evidence.messageTurnByOrdinal.get(ordinal) === turnId;
  });

  // RU-14 14th-pass #5 / Story 59.1 (the Claude judge's anchor rule,
  // ported): the ANCHOR is the call's last runner nudge after its turn (a ②
  // continue or a requery — they record no turn id, so the call is matched
  // on its original prompt), else the matched turn. A nudge quoting this
  // very instruction is the call's wherever it stands; the bare continue
  // only while nothing but nudges came since.
  const nudges = new Set<string>(args.continuationPrompt === undefined ? [] : [args.continuationPrompt].flat());
  const quotesThisCall = (text: string) => text.endsWith(`\n<instruction>\n${args.prompt}\n</instruction>`);
  let nudgeIdx = -1;
  let anchorTurnId = turnId;
  if (matchedIdx >= 0) {
    let onlyNudgesSince = true;
    for (let i = matchedIdx + 1; i < messages.length; i++) {
      const m = messages[i];
      if (m.type !== 'user') continue;
      const nudgeTurnId = nudges.has(m.content) && (onlyNudgesSince || quotesThisCall(m.content))
        ? messageTurnOf(m, evidence)
        : undefined;
      if (nudgeTurnId !== undefined) {
        nudgeIdx = i;
        anchorTurnId = nudgeTurnId;
      } else if (!nudges.has(m.content)) onlyNudgesSince = false;
    }
  }
  // Someone else's message after the anchor (Story 59.1, AC9/AC10): `inTurn`
  // when it was recorded before the anchor turn's task_complete — absorbed
  // into that answer (or the turn never completed). Unmapped = in turn.
  const anchorIdx = nudgeIdx >= 0 ? nudgeIdx : matchedIdx;
  let interjectedAfter = false;
  let interjectedInTurn = false;
  if (anchorIdx >= 0) {
    const completeLine = evidence.taskCompleteLine.get(anchorTurnId);
    for (const m of messages.slice(anchorIdx + 1)) {
      if (m.type !== 'user' || nudges.has(m.content) || isTurnAbortedMarker(m.content)) continue;
      interjectedAfter = true;
      const ordinal = ordinalOfMessageId(m.id);
      const line = ordinal !== null ? evidence.messageLineByOrdinal.get(ordinal) : undefined;
      if (completeLine === undefined || line === undefined || line < completeLine) interjectedInTurn = true;
    }
  }
  const interjection = {
    ...(interjectedAfter ? { interjectedAfter } : {}),
    ...(interjectedInTurn ? { interjectedInTurn } : {}),
  };

  // Terminal judgment: task_complete is the Codex stop_reason — of the
  // anchor turn, so a completed nudge turn is harvested rather than re-firing
  // the nudge forever. A task_complete carrying an error is NOT completion
  // (SR-B v2 #26 / ISSUE-174 — the Claude judge's API-error rule): the turn was
  // delivered but never answered, its assistant records are interim progress,
  // so it falls to ② below and the harvest fails it with the engine's notice.
  const anchorError = evidence.taskCompleteError.get(anchorTurnId);
  if (evidence.taskComplete.has(anchorTurnId) && anchorError === undefined) {
    const anchorAssistants = nudgeIdx >= 0
      ? messages.filter((m) => m.type === 'assistant' && messageTurnOf(m, evidence) === anchorTurnId)
      : assistantsInTurn;
    // RU-14.3 v2 verify12 신규-A (owner Q67 ⓐ): the answer is EVERY agent
    // message block of the anchor turn under the shared block rule — the
    // Claude judge's value for the same "text → tool → text" turn — not
    // task_complete's last_agent_message (the last block only, which dropped
    // the text written before a tool call). last_agent_message stays the
    // fallback for a turn whose messages did not parse.
    const response =
      joinAnswerBlocks(anchorAssistants.map((m) => m.content)) || (evidence.taskComplete.get(anchorTurnId) ?? '');
    return {
      verdict: 'completed',
      response,
      evidence: {
        ...base,
        assistantInTurn: anchorAssistants.length,
        lastAssistantStop: 'task_complete',
        ...(nudgeIdx >= 0 ? { detail: `${base.detail}+continue-harvested` } : {}),
        ...interjection,
      },
    };
  }
  // ISSUE-161: a user prompt after the matched one that is not the runner's
  // own nudge — a user talked in the session since — makes a bare "continue"
  // attach to it instead; the host then quotes the original instruction.
  const matchedOrdinal = matchedIdx >= 0 ? ordinalOfMessageId(messages[matchedIdx].id) : null;
  const followedByOtherPrompt =
    matchedIdx >= 0 &&
    (messages.slice(matchedIdx + 1).some((m) => m.type === 'user' && !nudges.has(m.content)) ||
      (matchedOrdinal !== null && evidence.stopRowOrdinals.some((o) => o > matchedOrdinal)));
  // Turn observed (started / user record present / explicitly aborted) but
  // never completed — or ended on an engine error → interrupted (②).
  if (anchorError !== undefined) out.turnError = anchorError;
  return {
    verdict: 'interrupted',
    evidence: {
      ...base,
      assistantInTurn: assistantsInTurn.length,
      lastAssistantStop:
        anchorError !== undefined ? 'task_complete_error' : evidence.turnAborted.has(turnId) ? 'turn_aborted' : null,
      ...(followedByOtherPrompt ? { followedByOtherPrompt } : {}),
      ...interjection,
    },
  };
}
