/**
 * SessionBufferManager — unified per-session message buffer
 * Story 27.1: Holds history + streaming messages in memory,
 * delivers all message data exclusively via WebSocket.
 */

import { promises as fsp } from 'fs';
import v8 from 'v8';
import type { EngineProvider, HistoryMessage, RawJSONLMessage } from '@hammoc/shared';
import { ROOT_BRANCH_KEY, COMPACT_MESSAGE_PREFIX, COMPACT_COMMAND_ECHO } from '@hammoc/shared';
import { transformToHistoryMessages, judgeModelSwitch1M } from './historyParser.js';
import { claudeTranscriptCache, type TranscriptReadOutcome, type TranscriptReadStats } from './claudeTranscriptCache.js';
import { sessionService } from './sessionService.js';
import { sessionHandoffStore, type SessionHandoffRecord } from './sessionHandoffStore.js';
import { stoppedTurnStore, type StoppedTurnRecord } from './stoppedTurnStore.js';
import { asPersonStopCard, transcriptAbortCard } from '../utils/transcriptAbortCard.js';
import {
  buildRawMessageTree,
  getActiveRawBranch,
  getDefaultRawBranchSelections,
  repairPostCompactParenting,
  strandedPostCompactUuids,
} from '../utils/messageTree.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sessionBufferManager');

/**
 * Stable-sort messages in place by ISO timestamp ascending.
 * Messages without a timestamp are pinned to their current position by using
 * a neighbour's timestamp fallback, so metadata-only nodes never jump to the
 * front or back of the list.
 *
 * The sort exists to interleave separate flows (the main dialogue and a
 * background flow's task-notification turns) by time — never to move a message
 * ahead of the message it hangs from. The SDK stamps some children EARLIER than
 * their parent: a compact summary 1-2ms before its boundary, a manual /compact
 * command echo (sent before the compaction ran) earlier still. So a message's sort
 * key is the later of its own timestamp and its parent's key (RU-03.1 v2 verify32
 * 신규-A) — the input is a tree walk, parents first; a parent not seen earlier in
 * the list (outside the branch, or re-parented away) leaves the message on its own
 * timestamp. `linkOf` names a message's id and its parent's id.
 */
export function sortHistoryMessagesByTimestamp<T extends Pick<HistoryMessage, 'timestamp'>>(
  messages: T[],
  linkOf: (m: T) => { id: string; parent?: string | null },
): void {
  const keyById = new Map<string, string>();
  const indexed = messages.map((m, i) => {
    const { id, parent } = linkOf(m);
    const own = m.timestamp || '';
    const parentKey = parent ? keyById.get(parent) : undefined;
    const ts = own && parentKey && parentKey > own ? parentKey : own;
    if (!keyById.has(id)) keyById.set(id, ts);
    return { m, i, ts };
  });
  indexed.sort((a, b) => {
    if (a.ts === b.ts) return a.i - b.i;
    if (!a.ts) return a.i - b.i;
    if (!b.ts) return a.i - b.i;
    return a.ts < b.ts ? -1 : 1;
  });
  for (let i = 0; i < indexed.length; i++) {
    messages[i] = indexed[i].m;
  }
}

const handoffNoticeId = (record: SessionHandoffRecord): string => `engine-handoff-${record.at}-${record.toSessionId}`;

/** SR-D v2 #5: the history row a moved message's "moved to" notice shows as. */
export function handoffNoticeMessage(record: SessionHandoffRecord): HistoryMessage {
  return {
    id: handoffNoticeId(record),
    type: 'system',
    subtype: 'engine-notice',
    content: '',
    timestamp: record.at,
    notice: {
      kind: 'engine_handoff',
      fromProvider: record.fromProvider,
      toProvider: record.toProvider,
      toSessionId: record.toSessionId,
      reason: record.reason,
    },
  };
}

/**
 * SR-D v2 #5: `messages` with the "moved to" notice of each record it does not hold yet,
 * each after the last message at or before the moment the message moved (the failed turn
 * comes before it, anything sent later after it). The same array when none was missing —
 * a buffer's canonical is never mutated in place (a sent array keeps its edition).
 */
export function withHandoffNotices(messages: HistoryMessage[], records: SessionHandoffRecord[]): HistoryMessage[] {
  if (records.length === 0) return messages;
  const held = new Set(messages.filter((m) => m.notice?.kind === 'engine_handoff').map((m) => m.id));
  const missing = records.map(handoffNoticeMessage).filter((m) => !held.has(m.id));
  if (missing.length === 0) return messages;
  const out = [...messages];
  for (const notice of missing) {
    let at = out.length;
    while (at > 0 && out[at - 1].timestamp && out[at - 1].timestamp > notice.timestamp) at--;
    out.splice(at, 0, notice);
  }
  return out;
}

/** A stopped turn's text is the record's when one equals the other or starts it (a recorded
 *  partial answer can end a few characters before the text the screen showed). */
const sameStoppedText = (a: string, b: string): boolean => a === b || a.startsWith(b) || b.startsWith(a);

/**
 * RU-08 v2 #43 · #44 · #45 (owner answer Q65 ⓑ): `messages` with what each stopped turn's
 * record leaves out — the stop card, and the text the screen showed that the record does
 * not hold. The same array when nothing was missing.
 *
 * A turn's span = from the first message at or after its start to the first message after
 * its end that starts another turn — a person's message, or a background task's completion
 * notice (which opens a turn of its own with no person's message, RU-08 v2 #46). A steer the
 * engine took mid-turn is before the end and stays in it. No message in that span (rewound,
 * another branch, outside a Codex tail window) ⇒ nothing is added — a card never lands on a
 * turn that is not shown.
 *  - The span's FIRST `system`/`abort` card (the record's own stop marker — Claude's
 *    `[Request interrupted by user…]`, Codex's `turn_aborted`) is the turn's card — a turn
 *    has one, and a card ahead of another can never be a later turn's; else one card goes
 *    after the span's last message.
 *  - RU-08 v2 #46 (owner answer Q69 ⓑ): either card speaks as a person's stop ("canceled by
 *    user" — asPersonStopCard), not neutrally: the store holds only turns a person stopped,
 *    so the doubt the neutral card keeps (a timeout leaves the same marker, Q64 ⓑ) is gone.
 *    A card with no record here (a timeout, a turn older than the store) stays neutral.
 *  - Each live text block an assistant message of the span holds (paired one to one) is
 *    the record's; the others go right before the turn's card, in their order.
 * Ids derive from the record, so every reload builds the same list.
 */
export function withStoppedTurns(messages: HistoryMessage[], records: StoppedTurnRecord[], sessionId: string): HistoryMessage[] {
  if (records.length === 0) return messages;
  let out = messages;
  const timeOf = (m: HistoryMessage): number => Date.parse(m.timestamp);
  const startsTurn = (m: HistoryMessage): boolean => m.type === 'user' || m.type === 'task_notification';
  for (const record of records) {
    const startMs = Date.parse(record.startedAt);
    const endMs = Date.parse(record.endedAt);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
    const baseId = `stopped-${sessionId}-${record.endedAt}`;
    if (out.some((m) => m.id === baseId || m.id.startsWith(`${baseId}-text-`))) continue;
    const first = out.findIndex((m) => timeOf(m) >= startMs);
    // The span opens on a message written DURING the turn. The first one after its start
    // may belong to a later stretch the list begins with — an auto-compaction's boundary,
    // when the list shows only the epoch after it — and taking that as the turn put its
    // whole text there.
    if (first < 0 || timeOf(out[first]) > endMs) continue;
    let end = first;
    while (end < out.length && !(startsTurn(out[end]) && timeOf(out[end]) > endMs)) end++;
    if (end === first) continue;

    let cardAt = -1;
    for (let i = first; i < end; i++) {
      if (out[i].type === 'system' && out[i].subtype === 'abort') { cardAt = i; break; }
    }
    if (cardAt >= 0 && out[cardAt].abortFromTranscript) {
      out = out.map((m, i) => (i === cardAt ? asPersonStopCard(m) : m));
    }
    const recorded = out.slice(first, end)
      .filter((m) => m.type === 'assistant')
      .map((m) => m.content.trim())
      .filter((text) => text.length > 0);
    const missing: string[] = [];
    for (const raw of record.texts ?? []) {
      const text = raw.trim();
      if (!text) continue;
      const pair = recorded.findIndex((r) => sameStoppedText(r, text));
      if (pair >= 0) recorded.splice(pair, 1);
      else missing.push(text);
    }
    if (cardAt >= 0 && missing.length === 0) continue;

    const timestamp = cardAt >= 0 ? out[cardAt].timestamp : out[end - 1].timestamp;
    const inserted: HistoryMessage[] = missing.map((content, i) => ({
      id: `${baseId}-text-${i}`,
      type: 'assistant',
      content,
      timestamp,
    }));
    if (cardAt < 0) inserted.push(asPersonStopCard(transcriptAbortCard(baseId, timestamp)));
    const at = cardAt >= 0 ? cardAt : end;
    out = [...out.slice(0, at), ...inserted, ...out.slice(at)];
  }
  return out;
}

/**
 * SR-D v2 verify4 N-1: the records of `all` (a Claude transcript's every record) whose
 * message moved on the shown `branch`. A record names no message — it belongs to the
 * point the conversation had reached when the message moved: the newest user/assistant
 * record at or before that moment, on any branch (the failed turn itself when it was
 * written). Only a branch through that point shows the notice — editing the failed
 * message or summarizing and continuing starts a branch that does not, and there the
 * notice would mark an answered message as moved. No such record (nothing written
 * before the move) ⇒ every branch holds the point. A `stranded` record (written after
 * a compact but left in the pre-compact tree — strandedPostCompactUuids) is no point:
 * the conversation was in the compact epoch, which no branch through it shows
 * (verify5 N-2).
 */
export function handoffsOnBranch(
  records: SessionHandoffRecord[],
  all: RawJSONLMessage[],
  branch: RawJSONLMessage[],
  stranded: ReadonlySet<string>,
): SessionHandoffRecord[] {
  if (records.length === 0) return records;
  const onBranch = new Set(branch.map((m) => m.uuid));
  return records.filter((record) => {
    let point: RawJSONLMessage | undefined;
    for (const m of all) {
      if ((m.type === 'user' || m.type === 'assistant') && m.timestamp && m.timestamp <= record.at
        && !stranded.has(m.uuid) && (!point || m.timestamp >= point.timestamp)) point = m;
    }
    return !point || onBranch.has(point.uuid);
  });
}

/**
 * Story 57.1: per-stage cost of one Claude reload, filled in by reloadFromJSONL
 * when the caller passes a sink. Callers fold it into their one-line turn-cost
 * log — nothing here reaches the wire.
 */
export interface ReloadTiming {
  /** Transcript → raw records. */
  readParseMs: number;
  /** Bytes the read stage pulled from the transcript (appended range on a cache hit or a copy load). */
  bytesRead: number;
  /** Story 66.2: bytes the read stage pulled from the transcript's on-disk copy (`cache: 'copy'`). */
  copyBytesRead: number;
  cache: TranscriptReadOutcome | 'none';
  /** Tree build + compact re-parenting + branch pick + transform + sort + branch info. */
  treeTransformMs: number;
  records: number;
  messages: number;
}

export interface SessionBuffer {
  sessionId: string;
  messages: HistoryMessage[];
  streaming: boolean;
  /**
   * Story 57.2: the canonical most recently sent to any socket, with its edition.
   * A sent array (and its messages) is never mutated afterwards — reloads and fork
   * seeding REPLACE `messages` — so this reference is the exact bytes that went out.
   */
  lastSent?: { edition: number; messages: HistoryMessage[] };
  /**
   * Story 57.2: socket id → the canonical edition that socket last received.
   * Story 57.3: with that edition's array, the source an earlier-page request
   * (stream:load-prefix) is answered from — the buffer's canonical by reference
   * (no copy), or a branch-switch result that never became the buffer.
   */
  socketRecords: Map<string, SocketRecord>;
  /**
   * SR-D v2 verify4 N-1: the "moved to" notice ids the Claude reload that built
   * `messages` already judged against its branch — shown or left out. A record written
   * after that reload is not among them (applySessionHandoffs adds it); one left out
   * stays out.
   */
  handoffsJudged?: ReadonlySet<string>;
  /**
   * Story 66.2: the source `messages` were read from (the Claude transcript, the Codex
   * rollout), measured right before the reload that placed them — null when it could not be
   * measured. Absent while no reload placed them (stream output alone, a fork's seed): such a
   * buffer is not retained past its last screen.
   */
  stamp?: SourceStamp | null;
  /** Story 66.2: a Codex tail window the background full read has not replaced yet — never retained. */
  tailWindow?: boolean;
  /**
   * Story 66.2: a stream took this buffer out of retention and nothing has checked it against
   * its source since — the turn's hydration does (hydrateSessionBuffer), or a reload placing
   * fresh messages clears it.
   */
  unverified?: boolean;
  /**
   * Story 66.4 (SM decision 7 ⓓ): no read has placed `messages` yet — the buffer was made empty
   * (a stream starting on a conversation nobody had open, a first load still reading) or the read
   * that was to fill it failed. Its emptiness says nothing about the conversation: a join gets
   * the history from the first-read gate, never "no history" from it. A reload placing messages,
   * a fork's seed, or a new conversation's confirmation (confirmNoHistory) clears it.
   */
  unread?: boolean;
}

/**
 * Story 66.4 (AC 10): how far one history read has got, live — the Claude transcript read
 * counts its transcript and on-disk-copy bytes as it goes, the Codex read its rollout bytes.
 * Every caller sharing the read sees the same object.
 */
export type HistoryReadProgress = TranscriptReadStats;

/**
 * Story 66.4 (SM decision 7 ⓓ): what a read placing the PRIOR turns of a running turn leaves out —
 * every message stamped at or after `before` (the turn's start) is the running turn's, which the
 * stream's replay carries. The same rule the history API applies with `streamStartedAt`.
 */
function priorTo(messages: HistoryMessage[], before: number | undefined): HistoryMessage[] {
  if (before === undefined) return messages;
  return messages.filter((m) => !(Date.parse(m.timestamp) >= before));
}

/**
 * Story 66.2: what a buffer's messages were read from — the file and its size and mtime right
 * before the read (`path` null: the session had no such file then). Any difference — a byte
 * appended, a rewrite, a Codex rollout packed to or unpacked from `.jsonl.zst` (ISSUE-198) —
 * means the buffer may no longer show the file.
 */
export interface SourceStamp {
  path: string | null;
  size: number;
  mtimeMs: number;
}

const sameStamp = (a: SourceStamp, b: SourceStamp): boolean =>
  a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs;

/**
 * Story 66.2 (SM decision 6): how long a buffer outlives the last screen on it, how many such
 * buffers stay, and their joint weight (characters — `approximateBufferWeight`).
 * 5 minutes: of December's re-joins that re-read a conversation the server had already
 * read, 58% came within 5 minutes of its last activity (68% within 10, 81% within 30) — the
 * bend. At most 4, within a sixteenth of the heap (half the transcript cache's budget): a
 * buffer let go opens again from the cache or its on-disk copy in a second or two, and the
 * server died twice at its 4GB heap limit (2026-12-06).
 */
export interface BufferRetentionLimits {
  ms: number;
  maxBuffers: number;
  budgetChars: number;
}

const RETENTION_LIMITS: BufferRetentionLimits = {
  ms: 5 * 60_000,
  maxBuffers: 4,
  budgetChars: Math.floor(v8.getHeapStatistics().heap_size_limit / 16),
};

/**
 * Story 66.2: a buffer's weight for the retention budget — the characters of its messages'
 * text (body, thinking, tool result output and error), summed once as it enters retention.
 * No serialization: an approximation, as the transcript cache's retained characters are.
 */
export function approximateBufferWeight(messages: readonly HistoryMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content?.length ?? 0;
    chars += m.thinking?.length ?? 0;
    chars += m.toolResult?.output?.length ?? 0;
    chars += m.toolResult?.error?.length ?? 0;
  }
  return chars;
}

interface RetainedBuffer {
  buffer: SessionBuffer;
  weight: number;
  timer: ReturnType<typeof setTimeout>;
}

/** Story 57.3: what one socket last received for a session. */
export interface SocketRecord {
  edition: number;
  messages: HistoryMessage[];
}

/**
 * Story 57.2: process-wide, monotonically increasing — an edition is never reused
 * within a process, so a destroyed-and-recreated buffer cannot collide with an
 * edition a client still holds. A restart reconnects every socket (fresh join).
 */
let editionCounter = 0;

/**
 * Pick the message that carries root-level (epoch) branch info.
 * The client renders branch pagination only on compact_boundary dividers and
 * visible user bubbles. The SDK stamps the summary echo 1-2ms BEFORE the
 * boundary, and a manual /compact leaves its command echo even earlier; the sort
 * keeps them below the boundary they hang from, but an echo whose parent link is
 * missing still sorts first — so attaching to messages[0] could pin the
 * pagination onto an invisible message (arrows never render, even in branch
 * viewer mode). The divider is looked up first.
 */
function findRootBranchCarrier(messages: HistoryMessage[]): HistoryMessage | undefined {
  return messages.find((m) => m.type === 'system' && m.subtype === 'compact_boundary')
    ?? messages.find(
      (m) => m.type === 'user'
        && !m.content.startsWith(COMPACT_MESSAGE_PREFIX)
        && m.content !== COMPACT_COMMAND_ECHO,
    )
    ?? messages[0];
}

/** A Codex reload asks for this many messages — the whole transcript in practice. */
const CODEX_RELOAD_LIMIT = 100000;

/** Story 66.2: a reload placed `buffer.messages`, read from the source `stamp` describes. */
function placedFrom(buffer: SessionBuffer, stamp: SourceStamp | null, tailWindow = false): void {
  buffer.stamp = stamp;
  if (tailWindow) buffer.tailWindow = true;
  else delete buffer.tailWindow;
  delete buffer.unverified;
  delete buffer.unread;
}

/**
 * RU-01.2.1 v2 #59: a first load in flight — what loadOnce hands every caller that
 * comes while it reads. `started` = this caller began it.
 * Story 66.4: `progress` — how far that read has got (the same object for every caller).
 */
export interface FirstLoad {
  done: Promise<void>;
  started: boolean;
  progress: HistoryReadProgress;
}

/** Story 66.4: a read the reload is part of — its live progress, and the running turn's start it reads up to. */
export interface HistoryRead {
  progress?: HistoryReadProgress;
  before?: number;
}

const newProgress = (): HistoryReadProgress => ({ outcome: 'hit', bytesRead: 0, copyBytesRead: 0 });

export class SessionBufferManager {
  private buffers = new Map<string, SessionBuffer>();
  /**
   * RU-01.2.1 v2 #59: per session, the first load filling a buffer it created.
   * Story 66.4 (AC 9): also a read filling a buffer that exists unread (fillOnce) — the one
   * gate every history read of a conversation goes through, one at a time.
   */
  private firstLoads = new Map<string, { buffer: SessionBuffer; done: Promise<void>; progress: HistoryReadProgress }>();
  private canonicalReplacedListener?: (sessionId: string, previous: HistoryMessage[]) => void;
  /** Story 66.2: buffers kept past their last screen — Map order is the order they were left. */
  private retained = new Map<string, RetainedBuffer>();
  private retentionLimits: BufferRetentionLimits;

  constructor(retention?: Partial<BufferRetentionLimits>) {
    this.retentionLimits = { ...RETENTION_LIMITS, ...retention };
  }

  create(sessionId: string, streaming = false): SessionBuffer {
    const existing = this.buffers.get(sessionId);
    if (existing) {
      // Story 66.2: a stream starting on a retained buffer takes it — retention ends, and the
      // turn's hydration checks it against its source before it counts as the turn's prefix.
      if (this.endRetention(sessionId)) existing.unverified = true;
      existing.streaming = streaming;
      return existing;
    }
    // Story 66.4: made empty — nothing read has placed its messages yet.
    const buffer: SessionBuffer = { sessionId, messages: [], streaming, socketRecords: new Map(), unread: true };
    this.buffers.set(sessionId, buffer);
    log.debug(`Buffer created for session ${sessionId}`);
    return buffer;
  }

  get(sessionId: string): SessionBuffer | undefined {
    return this.buffers.get(sessionId);
  }

  /**
   * RU-01.2.1 v2 #59: fill a session that has no buffer from its transcript — one read,
   * however many callers come while it runs. A buffer registered empty and still being
   * read is not an empty conversation: a caller that came meanwhile gets the same load
   * to wait on instead of the empty buffer (two screens opening the same conversation
   * at once both get its history, or both the failure). A failure destroys the buffer
   * it made (a later call reads again). The load writes only into the buffer it made —
   * one destroyed meanwhile (destroy also drops the load) keeps a newer buffer from an
   * older read. Undefined when the session has a buffer no first load is filling.
   * Story 66.4: a read filling an existing buffer (fillOnce) is the same gate — a caller gets
   * it while it runs. A failure leaves a buffer a stream holds (`streaming`) in place, unread:
   * the turn end places into it and the next join reads again. `before`: see HistoryRead.
   */
  loadOnce(sessionId: string, projectSlug: string, opts: { streaming?: boolean; timing?: ReloadTiming; before?: number } = {}): FirstLoad | undefined {
    const pending = this.firstLoads.get(sessionId);
    if (pending) return { done: pending.done, started: false, progress: pending.progress };
    if (this.buffers.has(sessionId)) return undefined;
    const buffer = this.create(sessionId, opts.streaming);
    const progress = newProgress();
    const done = this.reloadFromJSONL(sessionId, projectSlug, undefined, opts.timing, buffer, { progress, before: opts.before }).then(
      () => undefined,
      (err: unknown) => {
        if (this.buffers.get(sessionId) === buffer) {
          if (buffer.streaming) buffer.unread = true;
          else this.buffers.delete(sessionId);
        }
        throw err;
      },
    ).finally(() => {
      if (this.firstLoads.get(sessionId)?.buffer === buffer) this.firstLoads.delete(sessionId);
    });
    this.firstLoads.set(sessionId, { buffer, done, progress });
    return { done, started: true, progress };
  }

  /**
   * Story 66.4 (AC 9, SM decision 8): read the transcript into the session's EXISTING buffer
   * through loadOnce's gate — a stream's buffer made empty before anything read it (`unread`),
   * or one a stream took over from retention (`unverified` — the source is checked first and
   * read only when it moved on). The read in flight is shared — a join that comes while a
   * turn's hydration reads waits for it, and a hydration that starts while a join reads takes
   * that read — so a conversation is read once at a time. Undefined when there is nothing to
   * read for: no buffer (loadOnce makes one), or one already holding what was read.
   * The result goes into that buffer while it is still the session's. A failure leaves the
   * buffer in place, unread — a running turn's buffer is never dropped, and the next join reads
   * again. `before`: see HistoryRead.
   */
  fillOnce(sessionId: string, projectSlug: string, opts: { timing?: ReloadTiming; before?: number } = {}): FirstLoad | undefined {
    const pending = this.firstLoads.get(sessionId);
    if (pending) return { done: pending.done, started: false, progress: pending.progress };
    const buffer = this.buffers.get(sessionId);
    if (!buffer || (!buffer.unread && !buffer.unverified)) return undefined;
    const progress = newProgress();
    const done = (async () => {
      // Taken over from retention: unchanged since the read that placed it, it is what a read would place.
      if (!buffer.unread && (await this.verifyTakenOver(sessionId, projectSlug))) return;
      await this.reloadFromJSONL(sessionId, projectSlug, undefined, opts.timing, buffer, { progress, before: opts.before });
    })().then(
      () => undefined,
      (err: unknown) => {
        if (this.buffers.get(sessionId) === buffer) buffer.unread = true;
        throw err;
      },
    ).finally(() => {
      if (this.firstLoads.get(sessionId)?.buffer === buffer) this.firstLoads.delete(sessionId);
    });
    this.firstLoads.set(sessionId, { buffer, done, progress });
    return { done, started: true, progress };
  }

  /** Story 66.4: a gate read (loadOnce / fillOnce) of the session is in flight. */
  reading(sessionId: string): boolean {
    return this.firstLoads.has(sessionId);
  }

  /**
   * Story 66.4 (SM decision 7 ④ ⑤): the session is a new conversation — an id the server issued
   * for it, or one with no record on disk — so its stream's empty buffer IS its history: a join
   * answers "no history" at once instead of reading. A buffer something placed, or one a read is
   * filling, is left as it is.
   */
  confirmNoHistory(sessionId: string): void {
    const buffer = this.buffers.get(sessionId);
    if (!buffer?.unread || buffer.messages.length > 0 || this.firstLoads.has(sessionId)) return;
    delete buffer.unread;
  }

  setMessages(sessionId: string, messages: HistoryMessage[]): void {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) {
      log.warn(`setMessages: no buffer for session ${sessionId}`);
      return;
    }
    buffer.messages = messages;
    // Story 66.2: not what a read of this session's source placed (a fork's seed) — no stamp vouches for it.
    delete buffer.stamp;
    delete buffer.tailWindow;
    // Story 66.4: but it is the history a join answers with.
    delete buffer.unread;
  }

  addMessage(sessionId: string, message: HistoryMessage): void {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) {
      log.warn(`addMessage: no buffer for session ${sessionId}`);
      return;
    }
    buffer.messages.push(message);
  }

  setStreaming(sessionId: string, streaming: boolean): void {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) {
      log.warn(`setStreaming: no buffer for session ${sessionId}`);
      return;
    }
    buffer.streaming = streaming;
  }

  /**
   * The buffer a reload's result goes into: the session's, or — for a first load
   * (`target`) — the buffer that load made, while it is still the session's.
   */
  private placeInto(sessionId: string, target?: SessionBuffer): SessionBuffer | undefined {
    const buffer = this.buffers.get(sessionId);
    if (target) return buffer === target ? target : undefined;
    if (!buffer) log.warn(`setMessages: no buffer for session ${sessionId}`);
    return buffer;
  }

  /**
   * `target` (RU-01.2.1 v2 #59, loadOnce only): the buffer a first load made — the
   * result goes into it while it is still the session's, never into a newer one.
   * Story 66.4: `read` — the gate read this reload is (loadOnce / fillOnce): its live progress,
   * and `before`, the running turn's start — a read placing the prior turns of a running turn
   * leaves that turn's own lines out (its replay carries them) and vouches for no source stamp.
   * A reload placing from outside the gate (a turn end) waits for the gate read in flight, so
   * the later read is the one the buffer keeps.
   */
  async reloadFromJSONL(
    sessionId: string,
    projectSlug: string,
    branchSelections?: Record<string, number>,
    timing?: ReloadTiming,
    target?: SessionBuffer,
    read: HistoryRead = {},
  ): Promise<HistoryMessage[]> {
    if (!target && !branchSelections) await this.firstLoads.get(sessionId)?.done.catch(() => undefined);
    // Story 41.3 (AC5): provider-routed reload. A codex session has no Claude
    // JSONL — its transcript comes from the rollout store via the provider-
    // routed getSessionMessages (linear, no branch tree). Claude sessions keep
    // the direct JSONL parse + branch machinery below unchanged.
    const provider = await sessionService.getSessionProvider(projectSlug, sessionId);
    // Story 66.2: measured right before the read — a byte appended while it runs leaves the
    // stamp behind the buffer, and the next screen to come back reads again (the safe side).
    const measured = branchSelections ? undefined : await this.measureStamp(provider, projectSlug, sessionId);
    const stamp = read.before === undefined ? measured : null;
    if (provider === 'codex') {
      const { messages: transcript, partial } = await this.readCodexTranscript(sessionId, projectSlug, read);
      // RU-08 v2 #43: what the stopped turns' record leaves out (a Codex record holds no
      // unfinished answer) — before the moved-message notices, which place by time.
      const stopped = withStoppedTurns(transcript, await stoppedTurnStore.read(sessionId), sessionId);
      const historyMessages = priorTo(withHandoffNotices(stopped, await sessionHandoffStore.read(sessionId)), read.before);
      const into = branchSelections ? undefined : this.placeInto(sessionId, target);
      if (into) {
        into.messages = historyMessages;
        placedFrom(into, stamp ?? null, partial);
        if (partial) {
          void this.replaceWhenCodexComplete(sessionId, projectSlug, historyMessages).catch((err) => {
            log.warn(`codex full-transcript swap failed: session=${sessionId}`, err);
          });
        }
      }
      log.debug(`reloadFromJSONL (codex rollout): session=${sessionId}, ${historyMessages.length} messages${partial ? ' (tail window)' : ''}`);
      return historyMessages;
    }

    const filePath = sessionService.getSessionFilePath(projectSlug, sessionId);
    const readStartedAt = performance.now();
    // Story 57.1: incremental — only bytes appended since the last reload are read;
    // the output is identical to a whole-file parse (the cache's contract).
    // Story 66.4: a gate read's stats are its live progress.
    const readStats: TranscriptReadStats = read.progress ?? { outcome: 'hit', bytesRead: 0 };
    const rawMessages = await claudeTranscriptCache.getRecords(filePath, readStats, { reader: 'buffer' });
    const transformStartedAt = performance.now();
    if (timing) {
      timing.readParseMs = transformStartedAt - readStartedAt;
      timing.bytesRead = readStats.bytesRead;
      timing.copyBytesRead = readStats.copyBytesRead ?? 0;
      timing.cache = readStats.outcome;
      timing.treeTransformMs = 0;
      timing.records = rawMessages.length;
      timing.messages = 0;
    }
    if (rawMessages.length === 0) {
      const into = branchSelections ? undefined : this.placeInto(sessionId, target);
      if (into) {
        into.messages = [];
        placedFrom(into, stamp ?? null);
      }
      return [];
    }
    const tree = buildRawMessageTree(rawMessages);
    repairPostCompactParenting(tree);
    const defaults = getDefaultRawBranchSelections(tree.roots);
    const selections = branchSelections
      ? { ...defaults, ...branchSelections }
      : defaults;
    const { messages: branchMessages, branchPoints } = getActiveRawBranch(tree.roots, selections);
    const historyMessages = transformToHistoryMessages(branchMessages, projectSlug, sessionId);
    await judgeModelSwitch1M(historyMessages, projectSlug, sessionId);
    // Stable-sort by timestamp so that sibling subtrees (e.g. real-user flow
    // interleaved with task-notification injections from the queue runner)
    // interleave chronologically instead of the tree-DFS order, which could
    // place a newer subtree entirely before an older one. A child never sorts
    // ahead of its parent (the compact echo stays below its boundary).
    sortHistoryMessagesByTimestamp(historyMessages, (m) => ({ id: m.id, parent: m.parentId }));
    // Attach branchInfo to individual messages so the client can render branch navigation
    if (Object.keys(branchPoints).length > 0) {
      const idIndex = new Map<string, HistoryMessage>();
      for (const m of historyMessages) {
        idIndex.set(m.id, m);
      }
      for (const [msgId, info] of Object.entries(branchPoints)) {
        const msg = idIndex.get(msgId)
          // ROOT_BRANCH_KEY ('__root__') won't match any message ID —
          // attach to a message the client actually renders as a pagination
          // carrier so root-level branches are navigable.
          ?? (msgId === ROOT_BRANCH_KEY ? findRootBranchCarrier(historyMessages) : undefined);
        if (msg) {
          msg.branchInfo = info;
        }
      }
    }
    if (timing) {
      timing.treeTransformMs = performance.now() - transformStartedAt;
    }
    // SR-D v2 #5: the messages the engine fallback moved out of this conversation —
    // those that moved on this branch (verify4 N-1).
    // RU-08 v2 #44 · #45: a stopped turn whose record holds no stop marker (the engine was
    // closed, or the model never took the turn) still shows its stop card.
    const withStops = withStoppedTurns(historyMessages, await stoppedTurnStore.read(sessionId), sessionId);
    const handoffs = await sessionHandoffStore.read(sessionId);
    const shown = priorTo(handoffs.length === 0 ? withStops
      : withHandoffNotices(withStops,handoffsOnBranch(handoffs, rawMessages, branchMessages, strandedPostCompactUuids(tree))), read.before);
    if (timing) timing.messages = shown.length;
    const into = branchSelections ? undefined : this.placeInto(sessionId, target);
    if (into) {
      into.messages = shown;
      into.handoffsJudged = new Set(handoffs.map(handoffNoticeId));
      placedFrom(into, stamp ?? null);
    }
    log.debug(`reloadFromJSONL: session=${sessionId}, ${shown.length} messages`);
    return shown;
  }

  /**
   * A Codex transcript, whole. `partial` = the rollout cache answered a cold open
   * of a large file from its tail window while the full read runs in the
   * background (`hasMore` with every message inside the limit).
   */
  private async readCodexTranscript(
    sessionId: string,
    projectSlug: string,
    read: HistoryRead = {},
  ): Promise<{ messages: HistoryMessage[]; partial: boolean }> {
    const result = await sessionService.getSessionMessages(projectSlug, sessionId, {
      // Full-transcript reload (mirrors the claude path's whole-file parse)
      limit: CODEX_RELOAD_LIMIT,
      offset: 0,
    }, read.progress);
    const pagination = result?.pagination;
    return {
      messages: result?.messages ?? [],
      partial: !!pagination && pagination.hasMore && pagination.total <= CODEX_RELOAD_LIMIT,
    };
  }

  /**
   * RU-01.1.2 v2 #2: the tail window is an answer for the first screen, never the
   * whole conversation — once the background full read lands, the buffer's
   * canonical becomes the whole transcript and the viewers are told (the listener
   * sends them the new edition). Only while the buffer still holds the window this
   * reload placed and no turn is running: a later reload or a turn end owns the
   * canonical from then on (and schedules its own swap if it was a window too).
   */
  private async replaceWhenCodexComplete(
    sessionId: string,
    projectSlug: string,
    placed: HistoryMessage[],
  ): Promise<void> {
    const { codexRolloutCache } = await import('./codexRolloutCache.js');
    // A failed or superseded build leaves the window — the next open retries it.
    if (!(await codexRolloutCache.whenComplete(sessionId))) return;
    const holdsPlaced = (): SessionBuffer | undefined => {
      const buffer = this.buffers.get(sessionId);
      return buffer && buffer.messages === placed && !buffer.streaming ? buffer : undefined;
    };
    if (!holdsPlaced()) return;
    const stamp = await this.measureStamp('codex', projectSlug, sessionId);
    const { messages: transcript, partial } = await this.readCodexTranscript(sessionId, projectSlug);
    const stopped = withStoppedTurns(transcript, await stoppedTurnStore.read(sessionId), sessionId);
    const messages = withHandoffNotices(stopped, await sessionHandoffStore.read(sessionId));
    const buffer = holdsPlaced();
    if (!buffer || partial) return;
    buffer.messages = messages;
    // Story 66.2: the whole transcript now — a buffer that may be retained like any other.
    placedFrom(buffer, stamp);
    log.debug(`codex full transcript swapped in: session=${sessionId}, ${placed.length} → ${messages.length} messages`);
    this.canonicalReplacedListener?.(sessionId, placed);
  }

  /**
   * SR-D v2 #5: an idle buffer built before a move was recorded (the failed turn's own
   * end can read the record a moment before the fallback writes it) gets the missing
   * "moved to" notices — a screen joining it then sees where the message went. A
   * streaming buffer is left to its turn end, whose reload reads the records. A record
   * that reload already judged is not added again: one it left out moved on another
   * branch (verify4 N-1); one written after it moved on the buffer's branch, at its end.
   */
  async applySessionHandoffs(sessionId: string): Promise<void> {
    const records = await sessionHandoffStore.read(sessionId);
    const buffer = this.buffers.get(sessionId);
    if (!buffer || buffer.streaming) return;
    const judged = buffer.handoffsJudged;
    buffer.messages = withHandoffNotices(buffer.messages, judged ? records.filter((r) => !judged.has(handoffNoticeId(r))) : records);
  }

  /**
   * RU-01.1.2 v2 #2: told when a buffer's canonical was replaced outside a turn end
   * (`previous` = the canonical it replaced). One listener — the socket layer.
   */
  setCanonicalReplacedListener(listener: ((sessionId: string, previous: HistoryMessage[]) => void) | null): void {
    this.canonicalReplacedListener = listener ?? undefined;
  }

  /**
   * Story 57.2: record that `messages` (this buffer's canonical) is being sent to
   * `socketIds`. The same array as the last send keeps its edition; any other array
   * gets a new edition and becomes the last send. Returns the edition to put on the
   * wire, or undefined when the session has no buffer (send without one).
   */
  stampSend(sessionId: string, messages: HistoryMessage[], socketIds: Iterable<string>): number | undefined {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) return undefined;
    if (buffer.lastSent?.messages !== messages) {
      buffer.lastSent = { edition: ++editionCounter, messages };
    }
    const record: SocketRecord = buffer.lastSent;
    for (const id of socketIds) buffer.socketRecords.set(id, { edition: record.edition, messages: record.messages });
    return record.edition;
  }

  /**
   * Story 57.3: record a send to one socket of an array that is NOT the buffer's
   * canonical (the branch-switch reply). It gets a fresh edition and only this
   * socket's record moves — `lastSent` stays, so the socket's next turn end
   * (record edition ≠ last sent edition) is a full send, as with a dropped record.
   * Returns the edition, or undefined when the session has no buffer.
   */
  stampSocketSend(sessionId: string, socketId: string, messages: HistoryMessage[]): number | undefined {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) return undefined;
    const edition = ++editionCounter;
    buffer.socketRecords.set(socketId, { edition, messages });
    return edition;
  }

  /** Story 57.2: the last canonical sent for this session, if any. */
  lastSent(sessionId: string): { edition: number; messages: HistoryMessage[] } | undefined {
    return this.buffers.get(sessionId)?.lastSent;
  }

  /** Story 57.2: the edition this socket last received for this session. */
  socketEdition(sessionId: string, socketId: string): number | undefined {
    return this.buffers.get(sessionId)?.socketRecords.get(socketId)?.edition;
  }

  /** Story 57.3: the edition and array this socket last received for this session. */
  socketRecord(sessionId: string, socketId: string): SocketRecord | undefined {
    return this.buffers.get(sessionId)?.socketRecords.get(socketId);
  }

  /** Story 57.2: drop a socket's record (left, joined another session, disconnected).
   *  Story 57.3: a branch switch no longer drops it — see stampSocketSend. */
  forgetSocket(sessionId: string, socketId: string): void {
    this.buffers.get(sessionId)?.socketRecords.delete(socketId);
  }

  rekey(oldId: string, newId: string): void {
    const buffer = this.buffers.get(oldId);
    if (!buffer) {
      log.warn(`rekey: no buffer for session ${oldId}`);
      return;
    }
    // Story 66.2: a stream's buffer is never retained; one retained under the new id is replaced.
    this.endRetention(oldId);
    this.endRetention(newId);
    this.buffers.delete(oldId);
    buffer.sessionId = newId;
    this.buffers.set(newId, buffer);
    log.debug(`Buffer re-keyed: ${oldId} → ${newId}`);
  }

  destroy(sessionId: string): void {
    this.endRetention(sessionId);
    // RU-01.2.1 v2 #59: a first load in flight goes with its buffer — the next caller reads again.
    this.firstLoads.delete(sessionId);
    const deleted = this.buffers.delete(sessionId);
    if (deleted) {
      log.debug(`Buffer destroyed for session ${sessionId}`);
    }
  }

  /**
   * Story 66.2 (AC 7): the last screen left the session, or a turn nobody watched ended — the
   * seams that used to drop the buffer. It is kept a while instead, so coming back does not
   * re-read the transcript; the screen that comes back gets it only after `reclaim` found its
   * source unchanged. Dropped at once when it could not be trusted then — no reload placed its
   * messages (no stamp) or the stamp could not be measured, a Codex tail window, a buffer
   * still marked streaming or never checked since a stream took it — or when it alone is
   * heavier than the whole budget. Over the count or the budget, the buffers left longest ago go.
   * A buffer already retained is retained again from now: the screen that came back left while
   * its `reclaim` was still measuring — that check must not hand the buffer to a screen no
   * longer on it, which would leave it with neither a screen nor a clock.
   */
  release(sessionId: string): void {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) return;
    const trusted = !!buffer.stamp && !buffer.tailWindow && !buffer.streaming && !buffer.unverified;
    const weight = trusted ? approximateBufferWeight(buffer.messages) : Infinity;
    if (weight > this.retentionLimits.budgetChars) {
      this.destroy(sessionId);
      return;
    }
    const held: RetainedBuffer = { buffer, weight, timer: setTimeout(() => this.expire(sessionId, held), this.retentionLimits.ms) };
    // Never what keeps the process alive.
    held.timer.unref?.();
    this.endRetention(sessionId);
    this.retained.set(sessionId, held);
    log.debug(`Buffer retained for session ${sessionId} (${weight} chars, ${this.retained.size} retained)`);
    let total = 0;
    for (const r of this.retained.values()) total += r.weight;
    for (const [id, r] of this.retained) {
      if (this.retained.size <= this.retentionLimits.maxBuffers && total <= this.retentionLimits.budgetChars) break;
      total -= r.weight;
      this.destroy(id);
    }
  }

  /**
   * Story 66.2 (AC 7, 9): a screen coming back to a retained buffer. Its source is measured
   * again: unchanged since the read that placed the buffer's messages, the buffer is the
   * screen's as it was (retention ends); changed — appended to, rewritten, gone — the buffer is
   * dropped, and the caller's first load reads the source again. Screens coming back together
   * each check; the first to drop it leaves the others the one first load (loadOnce).
   */
  async reclaim(sessionId: string, projectSlug: string | undefined): Promise<void> {
    const held = this.retained.get(sessionId);
    if (!held) return;
    // No project to find the source by — nothing can vouch for the buffer.
    const unchanged = projectSlug ? await this.stampHolds(held.buffer, projectSlug) : false;
    // Taken meanwhile (a stream, another screen), let go, or retained again because this
    // screen left before the answer (`release`) — not this check's any more.
    if (this.retained.get(sessionId) !== held) return;
    if (unchanged) this.endRetention(sessionId);
    else this.destroy(sessionId);
  }

  /**
   * Story 66.2 (AC 7): whether a buffer a stream took out of retention still shows its source —
   * asked by the turn's hydration before the buffer counts as the turn's prefix. True for a
   * buffer that was not taken from retention (nothing to check). On false the caller reloads.
   */
  async verifyTakenOver(sessionId: string, projectSlug: string): Promise<boolean> {
    const buffer = this.buffers.get(sessionId);
    if (!buffer?.unverified) return true;
    const unchanged = await this.stampHolds(buffer, projectSlug);
    if (unchanged) delete buffer.unverified;
    return unchanged;
  }

  /** Story 66.2: whether the session is held past its last screen (visible for testing). */
  isRetained(sessionId: string): boolean {
    return this.retained.has(sessionId);
  }

  private endRetention(sessionId: string): boolean {
    const held = this.retained.get(sessionId);
    if (!held) return false;
    clearTimeout(held.timer);
    this.retained.delete(sessionId);
    return true;
  }

  private expire(sessionId: string, held: RetainedBuffer): void {
    if (this.retained.get(sessionId) !== held) return;
    this.retained.delete(sessionId);
    if (this.buffers.get(sessionId) === held.buffer) this.destroy(sessionId);
  }

  /** Whether `buffer`'s source is still as it was right before the read that placed its messages. */
  private async stampHolds(buffer: SessionBuffer, projectSlug: string): Promise<boolean> {
    const was = buffer.stamp;
    if (!was) return false;
    try {
      const provider = await sessionService.getSessionProvider(projectSlug, buffer.sessionId);
      const now = await this.measureStamp(provider, projectSlug, buffer.sessionId);
      return !!now && sameStamp(was, now);
    } catch {
      return false;
    }
  }

  /**
   * Story 66.2: the session's source as it is now — the Claude transcript, or the Codex
   * rollout wherever it currently is. Null when it cannot be measured (a buffer read from it
   * is then never handed out again unread).
   */
  private async measureStamp(provider: EngineProvider, projectSlug: string, sessionId: string): Promise<SourceStamp | null> {
    try {
      const file = provider === 'codex'
        ? await sessionService.getCodexRolloutPath(projectSlug, sessionId)
        : sessionService.getSessionFilePath(projectSlug, sessionId);
      if (!file) return { path: null, size: -1, mtimeMs: -1 };
      try {
        const stat = await fsp.stat(file);
        return { path: file, size: stat.size, mtimeMs: stat.mtimeMs };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { path: file, size: -1, mtimeMs: -1 };
        return null;
      }
    } catch {
      return null;
    }
  }

  /**
   * SR-C v2 #6: drop every buffer of a session not streaming — after the records under
   * them changed on disk (a backup restored in place, a project relocated: other text,
   * other slug in the image URLs). A join re-reads a missing buffer from disk; one that
   * stayed would be handed out as it was. A viewer still holding the old copy asks for an
   * earlier page against an edition no buffer knows, and is told to resync.
   * Story 66.2: buffers retained past their last screen are idle — they go too.
   */
  dropIdle(): number {
    let dropped = 0;
    for (const [sessionId, buffer] of this.buffers) {
      if (buffer.streaming) continue;
      this.endRetention(sessionId);
      this.buffers.delete(sessionId);
      this.firstLoads.delete(sessionId);
      dropped++;
    }
    if (dropped > 0) log.info(`Dropped ${dropped} idle session buffer(s) after an on-disk change`);
    return dropped;
  }

  /** Visible for testing */
  get size(): number {
    return this.buffers.size;
  }
}

export const sessionBufferManager = new SessionBufferManager();
