/**
 * SDK transcript judge (Story 52.1, Task 1.3 — algorithm port from the 51.3
 * spike with the QA fix applied).
 *
 * Reads the session transcript through the EXISTING parser (historyParser is
 * consumed, never modified — hard constraint 2) and judges the recovery
 * ladder for a call whose completed record is missing:
 *   ① no user record for this prompt occurrence → not delivered (also the
 *     DEFAULT when ①/② cannot be distinguished — contract §①② 구분 불가);
 *   ② user record present but no terminally-stopped assistant answer in the
 *     turn — or one the engine still owed a background follow-up after
 *     (2026-10-09) → interrupted;
 *   ③ user record + terminally-stopped assistant answer → harvest.
 *
 * 51.3 QA fix (Story 52.1 Task 1.3): assistant records are aggregated ONLY
 * within the matched turn — from the matched user prompt record up to the
 * NEXT user prompt record — so multi-turn recovery (later turns already on
 * disk behind the faulted one) cannot bleed subsequent turns' answers into
 * this call's harvested response. Tool-result carriers also arrive as
 * type:'user' rows in Claude JSONL and are NOT turn boundaries.
 *
 * Anchor roles — 52.5 CONFIRMED (Story 52.5, AC1 / SM Decision 1): the
 * contractual 'sent' anchor is the ENGINE ACCEPTANCE SIGNAL (session id
 * resolution — spawn return / onSessionIdResolved), because sent must be the
 * same signal the retry rule ⑵ ("failure reported before acceptance = proven
 * non-delivery") judges by. The transcript-round-tripped prompt UUID is NOT
 * the sent anchor — it is the PRIMARY BASIS OF JUDGMENT here (51.3 measured
 * it lands as the user record's own `uuid` field). The two are different
 * roles, not competing anchors.
 *
 * UUID-ABSENT mode is a FIRST-CLASS judgment path (Story 52.5, AC3): a call
 * with no planted UUID (the CLI engine has no request identifier at all;
 * spawned-turn harvests plant none) is judged by content-occurrence matching
 * alone — pass `promptUuid: undefined`. The CLI transcript is the same
 * Claude JSONL through the same parser, so this mode IS the CLI judge.
 *
 * Judgment-impossible ≠ not-delivered (Story 52.5, AC6): an EMPTY or absent
 * transcript is grounded evidence for ① (contract §①② 구분 불가 — the
 * record is provably not there), but an UNREADABLE transcript (parser
 * failure) is no evidence at all — it rejects with the defined
 * JUDGMENT_INDETERMINATE error instead of folding into ①.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { RawJSONLMessage } from '@hammoc/shared';
import { blockText, notificationTextFrom } from '../../utils/backgroundTaskPoller.js';
import { isBackgroundLaunchAck } from '../../utils/backgroundTaskTracker.js';
import { parseJSONLFile, parseTaskNotification } from '../historyParser.js';
import { ScriptRunnerError, SCRIPT_RUNNER_ERRORS } from './errors.js';
import type { RecoveryJudgment } from './types.js';

interface JudgeArgs {
  transcriptPath: string;
  prompt: string;
  /** Which occurrence of this exact prompt text this call should be (1-based). */
  occurrence: number;
  /** Absent/empty = UUID-absent (content-only) mode — the CLI-class path. */
  promptUuid?: string;
  /** The send PLANTED promptUuid (RU-14 2nd-pass #11 — the product resume
   * path). Then a UUID missing from the transcript means the call's own user
   * record is not there → not-delivered; the content fallback, which could
   * attach the call to an OLDER identical-text turn (a user's past turn in a
   * loaded session), is skipped. */
  uuidAuthoritative?: boolean;
  /** The runner's nudge forms for this call (RU-14 #24, ISSUE-161, Story
   * 59.1): the bare continue and the requeries quoting this prompt. The
   * call's LAST nudge after its turn is the judged anchor — a completed one
   * is harvested instead of firing yet another — and no nudge counts as
   * someone else's message. Absent = no continue recovery in flight. */
  continuationPrompt?: string | readonly string[];
  /** RU-14.3 v2 #3: the uuids of the records a fork copied from its origin
   * (forkCopiedUuids). A fork's first turn plants no uuid, and its transcript
   * opens with the origin's history — the same prompt text there is not this
   * call's, so those records are no content-match candidates. */
  copiedUuids?: ReadonlySet<string>;
}

/** Claude's "[Request interrupted by user…]" row — a stop, not a message
 * (matched strictly, the cliChatEngine rule). Shared with the resident-engine tail
 * judge (sessionTailState), which reads the same row as a turn end. */
export function isStopMarkerText(text: string): boolean {
  return /^\s*\[Request interrupted[^\]]*\]\s*$/i.test(text);
}

/** A message the engine absorbed into a running turn — recorded as a
 * `queued_command` attachment row, never as a user row — unless it is a
 * background-task completion delivered the same way. */
function absorbedMessageText(record: RawJSONLMessage): string | undefined {
  const att = record.type === 'attachment' ? record.attachment : undefined;
  if (att?.type !== 'queued_command' || typeof att.prompt !== 'string' || !att.prompt.trim()) return undefined;
  return parseTaskNotification(att.prompt) === null ? att.prompt : undefined;
}

/**
 * Someone else's message after the judged anchor (Story 59.1, AC9): a user
 * prompt or an absorbed message that is no runner nudge and no stop marker
 * (task notifications are neither prompts nor absorbed messages here).
 * `inTurn`: one landed before the anchor's turn ended — inside its answer.
 */
function interjectionAfter(
  records: RawJSONLMessage[],
  anchorIdx: number,
  anchorTurnEnd: number,
  nudges: ReadonlySet<string>,
): { after: boolean; inTurn: boolean } {
  let after = false;
  let inTurn = false;
  for (let i = anchorIdx + 1; i < records.length; i++) {
    const record = records[i];
    if (isSidechainRecord(record)) continue;
    const text = isUserPromptRecord(record) ? extractText(record.message!.content) : absorbedMessageText(record);
    if (text === undefined || nudges.has(text) || isStopMarkerText(text)) continue;
    after = true;
    if (i < anchorTurnEnd) inTurn = true;
  }
  return { after, inTurn };
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === 'object' && (block as { type?: string }).type === 'text'
          ? ((block as { text?: string }).text ?? '')
          : '',
      )
      .join('');
  }
  return '';
}

/**
 * RU-14.3 v2 verify12 신규-A (owner Q67 ⓐ): the ONE rule that turns a turn's
 * text blocks into a `prompt()` answer — both engines, every leg (Claude
 * transcript harvest, Codex rollout judge, both resume legs' live chunks), so
 * a call's value does not depend on the engine or on whether it ran live or
 * was crash-recovered. Text written around a tool call arrives as separate
 * blocks; joining them bare fused the boundary lines ("…14\n15" + "1\n2" →
 * "151"), and keeping only the last one dropped the earlier text. Blocks are
 * joined with a blank line; empty / whitespace-only blocks and the engine's
 * `(no content)` placeholder are skipped (as the stream handler, the chat
 * screen and the session export do). A block's own text is kept verbatim,
 * and a single block yields exactly its text.
 */
export function joinAnswerBlocks(blocks: readonly string[]): string {
  return blocks.filter((b) => b.trim() !== '' && b.trim() !== '(no content)').join('\n\n');
}

/** A Claude record's text blocks, one entry per `text` block (a string content is one block). */
function textBlocksOf(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    block && typeof block === 'object' && (block as { type?: string }).type === 'text'
      ? [(block as { text?: string }).text ?? '']
      : [],
  );
}

function hasToolResult(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block) => block && typeof block === 'object' && (block as { type?: string }).type === 'tool_result',
    )
  );
}

/** Transcript flags the shared parser type does not declare — read through a
 * local view (parser consumed as-is). */
interface RecordFlags {
  isCompactSummary?: boolean;
  isVisibleInTranscriptOnly?: boolean;
  isApiErrorMessage?: boolean;
  isSidechain?: boolean;
}

/** A subagent's record, interleaved into the parent transcript — never part
 * of the parent turn's boundary or answer (5th-pass #2). */
function isSidechainRecord(record: RawJSONLMessage): boolean {
  return (record as RawJSONLMessage & RecordFlags).isSidechain === true;
}

/** A REAL user prompt row — not a tool-result carrier, not a meta injection,
 * not an engine-written auto-compaction summary (RU-14 2nd-pass #16: the
 * "This session is being continued…" user row carries isCompactSummary but no
 * isMeta — measured in real transcripts — and used to split a long turn in
 * two, making a finished turn read as interrupted). 5th-pass #2: nor an
 * SDK-injected background-task completion (`<task-notification>`, the
 * product parser's own syntax test) — the agent continues the SAME turn after
 * it, and cutting there harvested the interim "running it in the
 * background…" line as the answer — nor a subagent's prompt row. */
function isUserPromptRecord(record: RawJSONLMessage): boolean {
  const flags = record as RawJSONLMessage & RecordFlags;
  if (
    record.type !== 'user' ||
    record.message?.role !== 'user' ||
    record.isMeta ||
    flags.isCompactSummary ||
    flags.isVisibleInTranscriptOnly ||
    isSidechainRecord(record) ||
    hasToolResult(record.message.content)
  ) {
    return false;
  }
  const text = extractText(record.message.content);
  return text.length > 0 && parseTaskNotification(text) === null;
}

/** A synthetic API-error assistant row (usage limit, overload, billing —
 * RU-14 2nd-pass #1). Measured shape: isApiErrorMessage:true, model
 * "<synthetic>", stop_reason "stop_sequence" — which the terminal check would
 * otherwise take for a completed answer.
 * Shared with the resident-engine tail judge (sessionTailState) — the turn it
 * closes is over there too. */
export function isApiErrorRecord(record: RawJSONLMessage): boolean {
  const flags = record as RawJSONLMessage & RecordFlags;
  const model = (record.message as { model?: string } | undefined)?.model;
  return record.type === 'assistant' && (flags.isApiErrorMessage === true || model === '<synthetic>');
}

function stopReasonOf(record: RawJSONLMessage): string | null {
  // stop_reason is present in the raw JSONL but undeclared on the shared
  // parser type — read it through a local view (parser consumed as-is).
  return (record.message as { stop_reason?: string | null } | undefined)?.stop_reason ?? null;
}

/** Background launches that are AGENTS reporting back ('Task' is the
 * pre-rename 'Agent'; SendMessage re-engages an idle one). A background SHELL
 * is left out: it may be a server meant to outlive the turn, and the engine's
 * own idle signal does not wait for one either (sdk-upstream-issues §35). */
const AGENT_LAUNCH_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task', 'SendMessage']);

/** The record fields the follow-up check reads beyond the shared parser type. */
interface FollowUpView {
  type?: string;
  content?: unknown;
  attachment?: { prompt?: unknown };
  message?: { content?: unknown };
  toolUseResult?: { agentId?: unknown };
}

/**
 * Whether the turn still owed the engine's own follow-up where its transcript
 * stops (incident 2026-10-09). The engine reaches end_turn while background
 * agents run and resumes by itself as each completion arrives — a crash in
 * that window leaves an interim reply that ends exactly like a final one. For
 * an agent launched IN this turn, two traces prove the turn was cut there:
 *  - no completion on record at all — it died with its engine (an agent
 *    reports while its engine lives — sdk-upstream-issues §30);
 *  - its completion handed to the engine (as a prompt, or folded into an
 *    attachment) after the last reply — the response it triggers never came.
 * Completions of anything else (a shell, an earlier turn's task) say nothing
 * about this turn: one arriving just before the next prompt is answered there
 * (measured over 10 days of transcripts — counting them flagged finished turns).
 * Launch acks and notifications are read the way the live tracker and the
 * tail reader read them (first-line ack test, all three notification records).
 */
function owesBackgroundFollowUp(records: RawJSONLMessage[], from: number, to: number, lastReplyIdx: number): boolean {
  const toolNames = new Map<string, string>();
  /** Agent launch tool_use id → the agent id a task-id-only notice names. */
  const agents = new Map<string, string | undefined>();
  const notices: Array<{ at: number; delivered: boolean; toolUseId?: string; taskIds: string[] }> = [];
  for (let i = from; i < to; i++) {
    const record = records[i];
    if (isSidechainRecord(record)) continue;
    const view = record as unknown as FollowUpView;
    const text = notificationTextFrom(view);
    const notice = text ? parseTaskNotification(text) : null;
    if (notice?.status) {
      notices.push({
        at: i,
        delivered: view.type === 'user' || view.type === 'attachment',
        toolUseId: notice.toolUseId,
        taskIds: notice.taskIds,
      });
      continue;
    }
    const content = view.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<{ type?: string; id?: string; name?: string; tool_use_id?: string; content?: unknown }>) {
      if (view.type === 'assistant' && block.type === 'tool_use' && block.id && block.name) {
        toolNames.set(block.id, block.name);
      } else if (
        view.type === 'user' &&
        block.type === 'tool_result' &&
        block.tool_use_id &&
        AGENT_LAUNCH_TOOLS.has(toolNames.get(block.tool_use_id) ?? '')
      ) {
        const ack = blockText(block.content);
        if (!isBackgroundLaunchAck(ack)) continue;
        const agentId = view.toolUseResult?.agentId;
        agents.set(block.tool_use_id, typeof agentId === 'string' ? agentId : /agentId: ([\w-]+)/.exec(ack)?.[1]);
      }
    }
  }
  for (const [toolUseId, agentId] of agents) {
    const own = notices.filter((n) => n.toolUseId === toolUseId || (agentId !== undefined && n.taskIds.includes(agentId)));
    if (own.length === 0 || own.some((n) => n.delivered && n.at > lastReplyIdx)) return true;
  }
  return false;
}

/** Read the transcript through the EXISTING parser; a read/parse failure is
 * judgment-impossible (defined error), never silently folded into ①.
 *
 * RU-14 #23: the shared parser SKIPS unparseable lines silently, so a
 * corrupted transcript used to come back as fewer (or zero) records and the
 * "record provably absent → ①" default fired on evidence that was never
 * whole. A raw pass (same line split as the parser) locates each unparseable
 * line as "after N parsed records" — 2nd-pass #17: only damage where the
 * missing record could be matters; an old torn line elsewhere must not make
 * every later judgment on the session indeterminate forever. */
async function readTranscript(
  transcriptPath: string,
): Promise<{ records: RawJSONLMessage[]; corruptAfter: number[] }> {
  try {
    const records = await parseJSONLFile(transcriptPath);
    const corruptAfter: number[] = [];
    if (existsSync(transcriptPath)) {
      let parsed = 0;
      for (const line of readFileSync(transcriptPath, 'utf8').trim().split('\n').filter(Boolean)) {
        try {
          JSON.parse(line);
          parsed++;
        } catch {
          corruptAfter.push(parsed);
        }
      }
    }
    return { records, corruptAfter };
  } catch (err) {
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.JUDGMENT_INDETERMINATE,
      `transcript unreadable at ${transcriptPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function judgeFromTranscript(args: JudgeArgs): Promise<RecoveryJudgment> {
  const { records, corruptAfter } = await readTranscript(args.transcriptPath);
  if (records.length === 0) {
    const corruptLines = corruptAfter.length;
    if (corruptLines > 0) {
      // File has content but NOTHING parsed — that is an unreadable
      // transcript, not a provably-absent record (RU-14 #23).
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.JUDGMENT_INDETERMINATE,
        `transcript at ${args.transcriptPath} has ${corruptLines} unparseable line(s) and no readable records — no ground to judge on`,
      );
    }
    // Empty/absent transcript = the record is provably not there → ① (the
    // contract's grounded default), NOT judgment-impossible.
    return {
      verdict: 'not-delivered',
      evidence: { transcriptFound: false, userRecordCount: 0, assistantInTurn: 0 },
    };
  }

  const uuidIdx = args.promptUuid
    ? records.findIndex((r) => isUserPromptRecord(r) && r.uuid === args.promptUuid)
    : -1;
  const contentMatches: number[] = [];
  records.forEach((r, i) => {
    if (r.uuid !== undefined && args.copiedUuids?.has(r.uuid)) return;
    if (isUserPromptRecord(r) && extractText(r.message!.content) === args.prompt) {
      contentMatches.push(i);
    }
  });

  const base = {
    transcriptFound: true,
    userRecordCount: contentMatches.length,
    uuidFoundInTranscript: uuidIdx >= 0,
    detail: !args.promptUuid
      ? 'uuid-absent-content-mode' // first-class CLI-class path (AC3)
      : uuidIdx >= 0
        ? 'matched-by-uuid'
        : 'matched-by-content',
  };
  // RU-14 2nd-pass #11: with a PLANTED uuid, its absence is the answer — the
  // call's own user record is not in the transcript. Falling back to content
  // could attach this call to an older identical-text turn.
  const authoritativeMiss = uuidIdx < 0 && !!args.promptUuid && args.uuidAuthoritative === true;
  if (authoritativeMiss || (uuidIdx < 0 && contentMatches.length < args.occurrence)) {
    // Where the missing record would sit: after the last record this call
    // could follow. Only damage at or beyond that point can hide it (#17).
    const lastKnown = authoritativeMiss
      ? -1
      : contentMatches.length > 0
        ? contentMatches[contentMatches.length - 1]
        : -1;
    const hiding = corruptAfter.filter((after) => after > lastKnown).length;
    if (hiding > 0) {
      // The record LOOKS absent, but unreadable lines where it would be mean
      // absence is not provable — refusing beats a possibly-duplicate ①
      // resend (RU-14 #23).
      throw new ScriptRunnerError(
        SCRIPT_RUNNER_ERRORS.JUDGMENT_INDETERMINATE,
        `transcript at ${args.transcriptPath} has ${hiding} unparseable line(s) where the missing user record could be`,
      );
    }
    return {
      verdict: 'not-delivered',
      evidence: { ...base, assistantInTurn: 0, ...(authoritativeMiss ? { detail: 'uuid-authoritative-miss' } : {}) },
    };
  }

  const matchedIdx = uuidIdx >= 0 ? uuidIdx : contentMatches[args.occurrence - 1];

  const turn = scanTurn(records, matchedIdx, corruptAfter);

  // RU-14 #24 / Story 59.1: the ANCHOR is the call's last runner nudge after
  // its turn (a ② continue or a requery already fired), else the prompt.
  // A nudge quoting this very instruction is the call's wherever it stands;
  // the bare continue only while nothing but nudges came since the turn — it
  // names "my previous instruction", which another prompt would take over.
  const nudges = new Set<string>(args.continuationPrompt === undefined ? [] : [args.continuationPrompt].flat());
  const quotesThisCall = (text: string) => text.endsWith(`\n<instruction>\n${args.prompt}\n</instruction>`);
  let nudgeIdx = -1;
  let onlyNudgesSince = true;
  for (let i = matchedIdx + 1; i < records.length; i++) {
    if (!isUserPromptRecord(records[i])) continue;
    const text = extractText(records[i].message!.content);
    if (nudges.has(text) && (onlyNudgesSince || quotesThisCall(text))) nudgeIdx = i;
    else if (!nudges.has(text)) onlyNudgesSince = false;
  }
  const anchorTurn = nudgeIdx >= 0 ? scanTurn(records, nudgeIdx, corruptAfter) : turn;
  const interjection = interjectionAfter(records, nudgeIdx >= 0 ? nudgeIdx : matchedIdx, anchorTurn.turnEnd, nudges);
  const evidence = {
    ...base,
    assistantInTurn: turn.assistants.length,
    lastAssistantStop: turn.lastStop,
    ...(turn.owed ? { detail: `${base.detail}+background-follow-up-owed` } : {}),
    ...(interjection.after ? { interjectedAfter: true } : {}),
    ...(interjection.inTurn ? { interjectedInTurn: true } : {}),
  };

  // Completed = the anchor turn's final assistant record carries a terminal
  // stop reason. A mid-kill leaves no assistant record or a null stop_reason.
  // A turn that ended on a synthetic API error is NOT completed (2nd-pass
  // #1) — it was delivered but never answered, so ② continue recovers it.
  // Nor is one whose engine still owed a background follow-up
  // (owesBackgroundFollowUp). A completed nudge turn is harvested rather
  // than re-firing the nudge forever. Messages after the anchor ride along
  // as evidence — the host asks again instead of delivering (Story 59.1).
  if (anchorTurn.terminal) {
    const response = joinAnswerBlocks(anchorTurn.assistants.flatMap((r) => textBlocksOf(r.message?.content)));
    return {
      verdict: 'completed',
      response,
      evidence: nudgeIdx >= 0 ? { ...evidence, detail: `${base.detail}+continue-harvested` } : evidence,
    };
  }
  // ISSUE-161: a prompt after this turn that is not the runner's own nudge —
  // a user talked in the session since — makes a bare "continue" attach to
  // that prompt instead; the host then quotes the original instruction.
  // (Stop markers count here: after a stop, continue quotes too.)
  const followedByOtherPrompt = records
    .slice(turn.turnEnd)
    .some((r) => isUserPromptRecord(r) && !nudges.has(extractText(r.message!.content)));
  return { verdict: 'interrupted', evidence: followedByOtherPrompt ? { ...evidence, followedByOtherPrompt } : evidence };
}

/** Scan one turn starting at a matched user-prompt index: gather its assistant
 * records (bounded by the next REAL user prompt — 51.3 QA fix) and report
 * whether the turn ended terminally. */
function scanTurn(
  records: RawJSONLMessage[],
  matchedIdx: number,
  corruptAfter: number[] = [],
): {
  assistants: RawJSONLMessage[];
  lastStop: string | null;
  terminal: boolean;
  turnEnd: number;
  apiError: string | undefined;
  /** The last reply stopped terminally, but a background follow-up was still owed. */
  owed: boolean;
} {
  let turnEnd = records.length;
  for (let i = matchedIdx + 1; i < records.length; i++) {
    if (isUserPromptRecord(records[i])) {
      turnEnd = i;
      break;
    }
  }
  // RU-14 3rd-pass #8: an unparseable line inside the turn may be the NEXT
  // user prompt — the boundary is unknown from there on, so the turn must
  // not absorb assistant records past it (they could answer another prompt).
  for (const after of corruptAfter) {
    if (after > matchedIdx && after < turnEnd) {
      turnEnd = after;
      break;
    }
  }
  const inTurn = records
    .slice(matchedIdx + 1, turnEnd)
    .filter((r) => r.type === 'assistant' && !isSidechainRecord(r));
  const last = inTurn.length > 0 ? inTurn[inTurn.length - 1] : undefined;
  const apiError = last !== undefined && isApiErrorRecord(last) ? extractText(last.message?.content) || 'API error' : undefined;
  // The engine's error notice is never part of an answer.
  const assistants = inTurn.filter((r) => !isApiErrorRecord(r));
  const lastStop = last !== undefined ? stopReasonOf(last) : null;
  const stopped =
    apiError === undefined && assistants.length > 0 && (lastStop === 'end_turn' || lastStop === 'stop_sequence');
  const owed = stopped && owesBackgroundFollowUp(records, matchedIdx + 1, turnEnd, records.lastIndexOf(last!, turnEnd - 1));
  return { assistants, lastStop, terminal: stopped && !owed, turnEnd, apiError, owed };
}

/**
 * Harvest the completed answer of the LAST turn matching `prompt` — the
 * product adapter's result-collection path after a detached spawned turn
 * settles (the transcript, not the stream, is the source of truth).
 */
export async function harvestLatestTurn(
  transcriptPath: string,
  prompt: string,
): Promise<{ ok: true; response: string } | { ok: false; reason: string; apiError?: string }> {
  const { records, corruptAfter } = await readTranscript(transcriptPath);
  let count = 0;
  let lastIdx = -1;
  records.forEach((r, i) => {
    if (isUserPromptRecord(r) && extractText(r.message!.content) === prompt) {
      count++;
      lastIdx = i;
    }
  });
  if (count === 0) return { ok: false, reason: 'no user record for the prompt' };
  // RU-14 2nd-pass #1: a turn that ended on a synthetic API error is a
  // failure, surfaced as such (the adapter fails fast instead of polling).
  const latest = scanTurn(records, lastIdx, corruptAfter);
  if (latest.apiError !== undefined) {
    return { ok: false, reason: 'turn ended in an API error', apiError: latest.apiError };
  }
  const judged = await judgeFromTranscript({
    transcriptPath,
    prompt,
    occurrence: count,
    // UUID-absent (content-only) mode — spawned turns carry no planted uuid.
  });
  if (judged.verdict === 'completed') return { ok: true, response: judged.response };
  return { ok: false, reason: `turn not completed (verdict=${judged.verdict})` };
}

/**
 * RU-14.3 v2 #3: the record uuids of a fork's origin. The screen's fork keeps
 * every copied record's uuid (61.12 measurement, harness/README.md), so these
 * tell the copied history in the fork from the fork's own turns. An origin
 * that is gone or unreadable is no evidence — it rejects
 * (JUDGMENT_INDETERMINATE) rather than letting a copied turn pass for this one.
 */
export async function forkCopiedUuids(originTranscriptPath: string): Promise<Set<string>> {
  if (!existsSync(originTranscriptPath)) {
    throw new ScriptRunnerError(
      SCRIPT_RUNNER_ERRORS.JUDGMENT_INDETERMINATE,
      `the fork's origin transcript ${originTranscriptPath} is gone — the history the fork copied cannot be told from its own turns`,
    );
  }
  const { records } = await readTranscript(originTranscriptPath);
  return new Set(records.map((r) => r.uuid).filter((u): u is string => typeof u === 'string'));
}

/**
 * Story 61.12: does the transcript hold this assistant message (main chain)?
 * The fork point check before a runner fork's first turn — the engine refuses
 * an unknown `resumeSessionAt` only as a generic resume error (Task 1
 * measurement), so the runner names the cause itself and sends nothing.
 * An unreadable transcript is no evidence: it rejects (JUDGMENT_INDETERMINATE).
 */
export async function transcriptHasAssistantMessage(transcriptPath: string, uuid: string): Promise<boolean> {
  const { records } = await readTranscript(transcriptPath);
  return records.some((r) => r.type === 'assistant' && r.uuid === uuid && !isSidechainRecord(r));
}
