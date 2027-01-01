/**
 * History Parser Service
 * Story 3.5: Session History Loading
 *
 * Parses Claude Code JSONL session files and transforms them
 * into HistoryMessage format for client display.
 *
 * Content blocks within a single assistant/user message are split into
 * separate HistoryMessages to match streaming segment order:
 *   thinking → text → tool_use (each) with tool_result merged by ID
 */

import fs from 'fs/promises';
import path from 'path';
import { createReadStream, existsSync } from 'fs';
import * as readline from 'node:readline';
import type {
  RawJSONLMessage,
  HistoryMessage,
  EngineNotice,
  ContentBlock,
  TextContentBlock,
  ThinkingContentBlock,
  ToolUseContentBlock,
  ToolResultContentBlock,
  ImageContentBlock,
  DocumentContentBlock,
  ImageRef,
} from '@hammoc/shared';
import { sanitizeToolResultContent, isInterruptFillerText, parseTextAttachmentNote, isFailedTaskToolResult, effectiveModelIs1M } from '@hammoc/shared';
import { sessionService } from './sessionService.js';
import { stripHumanLanguageNote } from '../utils/humanLanguageNote.js';
import { engine1MOptions, isModel1MUnavailable } from '../utils/engine1MContext.js';
import { textAttachmentChips } from '../utils/textAttachmentChips.js';
import { isClaudeUserStopMarker, transcriptAbortCard } from '../utils/transcriptAbortCard.js';
import { createLogger } from '../utils/logger.js';
import sharp from 'sharp';
import { buildImageFilename, buildThumbnailFilename, buildImageUrl, getImageDir } from '../utils/imageUtils.js';

const THUMBNAIL_MAX_WIDTH = 400;
const THUMBNAIL_MAX_HEIGHT = 300;

/** Read granularity of the full parse; an event-loop yield lands between chunks. */
const PARSE_CHUNK_BYTES = 8 * 1024 * 1024;

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Parse a JSONL file and return raw messages.
 *
 * Read in chunks split at the newline BYTE (UTF-8 safe), never as one string: a
 * transcript past V8's string limit (~512MB, real transcripts reach it) made a
 * whole-file read throw, so every caller — including the transcript cache's
 * fallback, which exists so a cache defect never surfaces as a load error —
 * failed to load it.
 *
 * Line rules are those of `content.trim().split('\n').filter(Boolean)`, applied a
 * line at a time by {@link takeJSONLLine} / {@link finishJSONLLines}.
 *
 * @param filePath Path to the JSONL session file
 * @param onRead Story 66.4: told the size of each chunk as it is read (a read someone waits on
 *   reports its progress from it)
 * @returns Array of parsed raw messages
 */
export async function parseJSONLFile(filePath: string, onRead?: (bytes: number) => void): Promise<RawJSONLMessage[]> {
  if (!existsSync(filePath)) {
    return [];
  }

  const state = newJSONLLineState();
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    let carry: Buffer = Buffer.alloc(0);
    let position = 0;
    while (position < size) {
      const chunk = Buffer.allocUnsafe(Math.min(PARSE_CHUNK_BYTES, size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      onRead?.(bytesRead);
      carry = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);

      const lastNewline = carry.lastIndexOf(0x0a);
      if (lastNewline === -1) continue; // a line spanning chunks — keep growing
      for (const line of carry.subarray(0, lastNewline).toString('utf-8').split('\n')) {
        takeJSONLLine(state, line);
      }
      carry = carry.subarray(lastNewline + 1);
      if (position < size) await yieldLoop();
    }
    return finishJSONLLines(state, carry.toString('utf-8'));
  } finally {
    await handle.close();
  }
}

/**
 * The full parse's progress through a transcript, one complete line at a time.
 * Shared by `parseJSONLFile` and the incremental transcript cache, whose output
 * must equal the full parse's for the same bytes.
 *
 * Story 66.2: the transcript cache keeps this state and its records on disk across
 * restarts. Changing what the line rules, `parseJSONLLine` or `dropUnreadPayloads`
 * produce means bumping `CACHE_VERSION` in claudeTranscriptCache.ts — a copy made
 * under the old rules is told apart by that number alone.
 */
export interface JSONLLineState {
  records: RawJSONLMessage[];
  /** Lines counted so far under the full parse's numbering (names `__line-N`). */
  lineIndex: number;
  /**
   * The whole content is trimmed first, so lines before the first non-whitespace
   * character are not counted and the first counted line is parsed with its
   * leading whitespace stripped.
   */
  started: boolean;
  /**
   * The trailing trim reaches the LAST non-blank line: a line that fails as-is but
   * parses once its trailing whitespace is stripped is a record only while nothing
   * non-blank follows it.
   */
  trimTail: RawJSONLMessage | null;
  /**
   * Approximate size of `records` in JSON characters — each line's length less the
   * payloads {@link dropUnreadPayloads} dropped. The transcript cache bounds its
   * memory by this, since a transcript's file size no longer tracks what it holds.
   */
  retainedChars: number;
}

export function newJSONLLineState(): JSONLLineState {
  return { records: [], lineIndex: 0, started: false, trimTail: null, retainedChars: 0 };
}

/** Apply the full parse's line rules to one complete line (no newline). */
export function takeJSONLLine(state: JSONLLineState, line: string): void {
  if (line === '') return; // empty lines are dropped without being counted
  const blank = line.trim() === '';
  if (!state.started) {
    if (blank) return; // leading whitespace — trimmed away before counting
    state.started = true;
    line = line.trimStart();
  }
  const index = state.lineIndex++;
  if (blank) return; // counted, never a record, and leaves a pending trimTail standing
  state.trimTail = null;
  const { record, dropped } = parseLine(line, index);
  if (record) {
    state.records.push(record);
    state.retainedChars += line.length - dropped;
    return;
  }
  const trimmed = line.trimEnd();
  if (trimmed !== line) state.trimTail = parseJSONLLine(trimmed, index);
}

/**
 * The full parse's answer: the records taken so far, plus whatever the trailing
 * unterminated `fragment` contributes. Returns a new array; `state` is unchanged.
 */
export function finishJSONLLines(state: JSONLLineState, fragment: string): RawJSONLMessage[] {
  const records = state.records.slice();
  let text = fragment;
  if (!state.started) text = text.trimStart();
  if (text.trim() === '') {
    if (state.trimTail) records.push(state.trimTail);
    return records;
  }
  const record = parseJSONLLine(text.trimEnd(), state.lineIndex);
  if (record) records.push(record);
  return records;
}

/**
 * Parse one transcript line the way every Claude JSONL reader must (the full parse,
 * the tail reader and the incremental transcript cache share it, so the synthetic-id
 * rule lives in one place). `lineIndex` is the line's slot in the full parse's
 * counting — it names uuid-less records (`__line-N`). Returns null for a line that
 * is not a JSON record (partial write, blank, garbage). Story 66.2: the transcript
 * cache's on-disk copy holds these records — change the rule and bump `CACHE_VERSION`
 * in claudeTranscriptCache.ts.
 */
export function parseJSONLLine(line: string, lineIndex: number): RawJSONLMessage | null {
  return parseLine(line, lineIndex).record;
}

/** {@link parseJSONLLine} plus how many characters of the line were dropped as unread payload. */
function parseLine(line: string, lineIndex: number): { record: RawJSONLMessage | null; dropped: number } {
  let parsed: RawJSONLMessage;
  try {
    parsed = JSON.parse(line) as RawJSONLMessage;
  } catch {
    // Skip invalid JSON lines (e.g. trailing newlines, partial writes)
    return { record: null, dropped: 0 };
  }
  if (typeof parsed !== 'object' || parsed === null) return { record: null, dropped: 0 }; // not a record
  // queue-operation messages lack uuid — assign a synthetic one
  if (!parsed.uuid) {
    parsed.uuid = `__line-${lineIndex}`;
  }
  return { record: parsed, dropped: Math.min(line.length, dropUnreadPayloads(parsed, line.length)) };
}

/**
 * Drop the transcript payloads no Hammoc reader uses, so a parsed transcript costs
 * memory in proportion to the conversation rather than to the images the agent
 * looked at. Real transcripts reach 1GB+ and were mostly these payloads (2026-12-06:
 * a 1.3GB transcript held 2.4GB of heap in the transcript cache; the server died at
 * its 4GB heap limit with four such sessions open):
 *  - image / document bytes inside a `tool_result` — the history view keeps only a
 *    tool result's text, and nothing else decodes them (only a user's own attachment
 *    blocks are turned into image files, and those sit outside any tool_result);
 *  - `toolUseResult.file.base64` — the structured copy of a Read of an image/PDF;
 *    readers take only small fields (status, answers, agentId, stdout, backgroundTaskId);
 *  - the `message` of an `api-request-blob` record — Claude Code's own request dump,
 *    read by nothing here.
 * The records and blocks themselves stay, so record counts, ids, block types and
 * image counts are unchanged. Files that are rewritten (relink, thinking strip)
 * re-read their own bytes, never these parsed records.
 * Story 66.2: what this drops is what the transcript cache's on-disk copy holds —
 * change it and bump `CACHE_VERSION` in claudeTranscriptCache.ts.
 */
function dropUnreadPayloads(record: RawJSONLMessage, lineLength: number): number {
  const rec = record as RawJSONLMessage & { message?: unknown; toolUseResult?: unknown };
  if ((rec.type as string) === 'api-request-blob') {
    delete rec.message;
    return lineLength;
  }
  let dropped = 0;
  const file = (rec.toolUseResult as { file?: { base64?: unknown } } | undefined)?.file;
  if (file && typeof file === 'object' && typeof file.base64 === 'string') {
    dropped += file.base64.length;
    delete file.base64;
  }
  const content = (rec.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return dropped;
  for (const block of content as Array<{ type?: string; content?: unknown }>) {
    if (block?.type !== 'tool_result' || !Array.isArray(block.content)) continue;
    for (const inner of block.content as Array<{ source?: { data?: unknown } }>) {
      if (inner?.source && typeof inner.source.data === 'string') {
        dropped += inner.source.data.length;
        delete inner.source.data;
      }
    }
  }
  return dropped;
}

export interface JSONLTailResult {
  messages: RawJSONLMessage[];
  /** Byte offset just past the last COMPLETE line consumed; pass back as the next `fromOffset`. */
  nextOffset: number;
  /** Number of parsed-line slots consumed (for keeping synthetic `__line-N` uuids unique across chunks). */
  linesConsumed: number;
}

/**
 * Incrementally parse a JSONL file from a byte offset — the append-only counterpart to
 * `parseJSONLFile`. Only the bytes past `fromOffset` are read, so per-call cost tracks the
 * NEW content, not the whole transcript (which made long CLI sessions O(turn × file)).
 *
 * Consumption stops at the last newline in the read window: a trailing partial line (a
 * write in progress) is left unconsumed and `nextOffset` points at its first byte, so the
 * next call re-reads it once complete. Splitting on the newline BYTE is UTF-8 safe (0x0A
 * never occurs inside a multibyte sequence), so a multibyte character can never be cut.
 *
 * Callers must commit `nextOffset` only after this resolves — on throw (EBUSY/AV lock
 * mid-write) the offset stays put and the byte range is retried, same invariant as the
 * full-parse path it replaces.
 */
export async function parseJSONLTail(
  filePath: string,
  fromOffset: number,
  lineIndexBase = 0
): Promise<JSONLTailResult> {
  const empty: JSONLTailResult = { messages: [], nextOffset: fromOffset, linesConsumed: 0 };
  if (!existsSync(filePath)) {
    return empty;
  }

  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    if (size <= fromOffset) return empty;

    const buffer = Buffer.allocUnsafe(size - fromOffset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, fromOffset);
    const chunk = buffer.subarray(0, bytesRead);

    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline === -1) return empty; // only a partial line so far — wait for its newline

    const lines = chunk
      .subarray(0, lastNewline + 1)
      .toString('utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0);

    const messages: RawJSONLMessage[] = [];
    for (let i = 0; i < lines.length; i++) {
      const parsed = parseJSONLLine(lines[i], lineIndexBase + i);
      if (parsed) messages.push(parsed);
    }

    return { messages, nextOffset: fromOffset + lastNewline + 1, linesConsumed: lines.length };
  } finally {
    await handle.close();
  }
}

/**
 * The attachment names of a user message that carries attachments and no typed
 * text ('' otherwise) — the same names its reloaded chips show: a document's
 * title, `image-N` for an image block, the saved file of a text attachment.
 */
function attachmentOnlyPrompt(content: unknown): string {
  const blocks: Array<{ type?: string; text?: unknown; title?: unknown; source?: { type?: string } }> =
    typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  const names: string[] = [];
  const notePaths: string[] = [];
  let images = 0;
  let documents = 0;
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const { text, paths } = parseTextAttachmentNote(cleanCommandTags(block.text));
      if (text.trim()) return '';
      notePaths.push(...paths);
    } else if (block?.type === 'image') {
      names.push(`image-${++images}`);
    } else if (block?.type === 'document') {
      documents++;
      names.push(typeof block.title === 'string' && block.title
        ? block.title
        : block.source?.type === 'text' ? `text-${documents}.txt` : `pdf-${documents}.pdf`);
    }
  }
  names.push(...textAttachmentChips(notePaths).map((chip) => chip.name ?? ''));
  return names.filter(Boolean).join(', ');
}

/**
 * Lightweight stream-based JSONL parser for session metadata extraction.
 * Reads line-by-line using readline streams instead of loading the entire
 * file into memory. Extracts firstPrompt and messageCount without building
 * a full message array.
 *
 * @param filePath Path to the JSONL session file
 * @returns Session metadata (firstPrompt, messageCount) or null if file missing/unparseable
 */
export async function parseJSONLSessionMeta(
  filePath: string
): Promise<{ firstPrompt: string; messageCount: number; cwd?: string } | null> {
  if (!existsSync(filePath)) {
    return null;
  }

  return new Promise((resolve) => {
    let firstPrompt = '';
    let messageCount = 0;
    let firstPromptFound = false;
    let cwd: string | undefined;
    let settled = false;

    const settle = (value: { firstPrompt: string; messageCount: number; cwd?: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const stream = createReadStream(filePath, { encoding: 'utf-8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const parsed = JSON.parse(line);
        const type = parsed.type;

        if (!cwd && parsed.cwd && typeof parsed.cwd === 'string') {
          cwd = parsed.cwd;
        }

        if (type === 'user' || type === 'assistant') {
          messageCount++;
        }

        // Extract firstPrompt from the first user message
        if (!firstPromptFound && type === 'user') {
          firstPromptFound = true;
          const content = parsed.message?.content;
          if (typeof content === 'string') {
            firstPrompt = content;
          } else if (Array.isArray(content)) {
            const textBlock = content
              .filter((b: { type: string }) => b.type === 'text')
              .find(
                (b: { text?: string }) =>
                  typeof b.text === 'string' && cleanCommandTags(b.text).trim()
              );
            if (textBlock && typeof textBlock.text === 'string') {
              firstPrompt = textBlock.text;
            }
          }
          // A first message of attachments with no typed text (RU-03.3 v2 #27) is
          // named by its attachments — an empty first prompt reads as an empty
          // session, hidden from the list.
          const attached = attachmentOnlyPrompt(content);
          if (attached) firstPrompt = attached;
        }
      } catch {
        // Skip invalid JSON lines
      }
    });

    rl.on('close', () => {
      settle({ firstPrompt, messageCount, cwd });
    });

    rl.on('error', () => {
      settle(null);
    });

    stream.on('error', () => {
      rl.close();
      settle(null);
    });
  });
}

/**
 * Sort messages by parentUuid to maintain conversation order
 * Uses BFS traversal based on parent-child relationships
 * @param messages Array of raw messages
 * @returns Sorted array of messages in conversation order
 */
export function sortMessagesByParentUuid(messages: RawJSONLMessage[]): RawJSONLMessage[] {
  const childrenMap = new Map<string, RawJSONLMessage[]>();

  // Build children map
  for (const msg of messages) {
    if (msg.parentUuid) {
      const children = childrenMap.get(msg.parentUuid) || [];
      children.push(msg);
      childrenMap.set(msg.parentUuid, children);
    }
  }

  // Find root messages (no parentUuid)
  const roots = messages.filter((m) => !m.parentUuid);

  // Sort roots by timestamp
  roots.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  // BFS traversal
  const sorted: RawJSONLMessage[] = [];
  const queue = [...roots];

  while (queue.length > 0) {
    const current = queue.shift()!;
    sorted.push(current);

    const children = childrenMap.get(current.uuid) || [];
    // Sort children by timestamp for consistent ordering
    children.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    queue.push(...children);
  }

  // Final sort by timestamp to handle session resume scenarios
  // where multiple root trees exist and BFS order doesn't reflect chronological order
  sorted.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  return sorted;
}

/**
 * Extract text content from message content
 * Handles both string content and array of content blocks
 * @param content The message content (string or ContentBlock[])
 * @returns Extracted text string
 */
function extractTextContent(content: string | ContentBlock[] | undefined): string {
  if (!content) return '';

  // If content is a string, return it directly
  if (typeof content === 'string') {
    return content;
  }

  // If content is an array, extract text from text blocks
  if (Array.isArray(content)) {
    return content
      .filter((block): block is TextContentBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
  }

  return '';
}

const extractImagesLog = createLogger('historyParser:extractImages');

/**
 * Extract image/PDF attachments from message content as URL-based ImageRef[].
 * Story 27.2: Computes SHA-256 hash of base64 data to generate deterministic URLs.
 * Lazy backfill: writes image file to disk if not already present (for pre-existing sessions).
 * Story BS-11: PDF document blocks bypass the disk/URL/sharp path entirely — they
 * yield a URL-less ref (empty url, mimeType `application/pdf`) that the client
 * renders as icon + filename. Stage 2 introduces workspace storage + download.
 */
function extractImages(content: ContentBlock[] | undefined, projectSlug?: string, sessionId?: string): ImageRef[] | undefined {
  if (!content || !Array.isArray(content)) return undefined;
  if (!projectSlug || !sessionId) return undefined;

  const attachmentBlocks = content.filter(
    (block): block is ImageContentBlock | DocumentContentBlock => block.type === 'image' || block.type === 'document'
  );
  if (attachmentBlocks.length === 0) return undefined;

  const projectDir = sessionService.getProjectDir(projectSlug);
  const imageDir = getImageDir(projectDir, sessionId);
  const images: ImageRef[] = [];

  let imageCount = 0;
  let pdfCount = 0;
  for (const block of attachmentBlocks) {
    if (block.type === 'document') {
      const isTextDoc = block.source.type === 'text';
      pdfCount++;
      images.push({
        url: '',
        mimeType: block.source.media_type,
        // title is set by buildUserMessage on send (BS-11 Task 7 / BS-16 for text);
        // older or externally-written blocks may lack it
        name: block.title || (isTextDoc ? `text-${pdfCount}.txt` : `pdf-${pdfCount}.pdf`),
      });
      continue;
    }
    imageCount++;
    const i = imageCount;
    try {
      const filename = buildImageFilename(block.source.data, block.source.media_type);
      if (!filename) continue;

      const thumbFilename = buildThumbnailFilename(block.source.data, block.source.media_type);
      const url = buildImageUrl(projectSlug, sessionId, filename);

      // Lazy backfill: write image & thumbnail to disk if missing
      const filePath = path.join(imageDir, filename);
      const thumbPath = thumbFilename ? path.join(imageDir, thumbFilename) : null;
      if (!existsSync(filePath)) {
        const buffer = Buffer.from(block.source.data, 'base64');
        // Fire-and-forget async write — next parse will find it on disk
        fs.mkdir(imageDir, { recursive: true })
          .then(async () => {
            await fs.writeFile(filePath, buffer);
            if (thumbPath && !existsSync(thumbPath)) {
              await sharp(buffer)
                .resize(THUMBNAIL_MAX_WIDTH, THUMBNAIL_MAX_HEIGHT, { fit: 'inside' })
                .toFile(thumbPath);
            }
          })
          .catch((err) => extractImagesLog.warn(`Lazy backfill failed for ${filename}: ${err}`));
      } else if (thumbPath && !existsSync(thumbPath)) {
        // Original exists but thumbnail missing — backfill thumbnail only
        fs.readFile(filePath)
          .then((buffer) =>
            sharp(buffer)
              .resize(THUMBNAIL_MAX_WIDTH, THUMBNAIL_MAX_HEIGHT, { fit: 'inside' })
              .toFile(thumbPath),
          )
          .catch((err) => extractImagesLog.warn(`Thumbnail backfill failed for ${filename}: ${err}`));
      }

      // Only include thumbnailUrl when the file actually exists on disk
      const thumbnailUrl =
        thumbPath && existsSync(thumbPath)
          ? buildImageUrl(projectSlug, sessionId, thumbFilename!)
          : undefined;

      images.push({
        url,
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
        mimeType: block.source.media_type,
        name: `image-${i}`,
      });
    } catch (err) {
      extractImagesLog.warn(`Failed to process image block ${i}: ${err}`);
    }
  }

  return images.length > 0 ? images : undefined;
}

/**
 * Check if content is a task-notification message inserted by the SDK.
 *
 * Story 47.4 (AC1, design decision 1): this answers ONE question — "is this a
 * notification?" (syntax). It used to answer two, because a `null` return also
 * meant "this is not a resolution signal" (semantics), and the two were welded
 * together by a status allow-list. A `<status>killed</status>` (35 records
 * across projects, still occurring 2026-08-14) therefore switched off display,
 * gate-2 resolution AND Story 47.1's pre-anchor discard exemption at once —
 * across all six consumers of this parser.
 *
 * The semantic judgment now lives at each consumption point: resolution and
 * live emit require `status` to be PRESENT (a Monitor progress event carries
 * `<event>` and no `<status>` — it is a progress report, not a completion, and
 * resolving on it would kill a live task), and display requires it too because
 * every renderer interpolates the value.
 *
 * @param content The raw message content
 * @returns Parsed notification data (`status` absent when the notification
 *   carries no `<status>` tag), or null if this is not a notification at all
 */
export function parseTaskNotification(content: string): { taskId: string; taskIds: string[]; status?: string; summary: string; toolUseId?: string } | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith('<task-notification>')) return null;

  // <task-id> is the ONLY syntax signal separating an SDK-generated notification
  // from a user message that happens to start with the tag text. <status> is no
  // longer part of that test — it is a semantic field, so requiring it here made
  // every unknown status look like "not a notification" (see the doc above).
  if (!/<task-id>/.test(trimmed)) return null;

  const statusMatch = trimmed.match(/<status>([\s\S]*?)<\/status>/);
  const summaryMatch = trimmed.match(/<summary>([\s\S]*?)<\/summary>/);
  const toolUseIdMatch = trimmed.match(/<tool-use-id>([\s\S]*?)<\/tool-use-id>/);
  // Story 47.4 (AC3): a boot-orphan summary can name 2-3 tasks in one
  // notification and reading only the first was a SILENT truncation. Expose all
  // of them. `taskId` keeps its "first one" meaning because it rides the wire
  // event as a required string — widening THAT would break the epic's
  // "wire events unchanged" constraint. Every multi-id notification observed
  // carries NO <tool-use-id>; a task id resolves only a launch whose ack bound
  // it (the whole-transcript tail reader, sessionTailState), never by guess.
  const taskIds = [...trimmed.matchAll(/<task-id>([\s\S]*?)<\/task-id>/g)].map((m) => m[1].trim());

  return {
    taskId: taskIds[0] ?? '',
    taskIds,
    status: statusMatch?.[1]?.trim() || undefined,
    summary: summaryMatch?.[1] ?? '',
    toolUseId: toolUseIdMatch?.[1]?.trim() || undefined,
  };
}

/**
 * Clean up command tags from user messages.
 * Converts "<command-message>X</command-message>\n<command-name>/Y</command-name>\n<command-args>Z</command-args>"
 * to "/Y Z". Empty args drop cleanly, leaving just "/Y".
 * @param content The raw message content
 * @returns Cleaned content showing the command and its arguments
 */
export function cleanCommandTags(content: string): string {
  // The harness writes these as a standalone message that OPENS with the tag; a
  // user message that merely quotes the tag text (a pasted log, this file) is
  // ordinary text and must survive.
  const head = content.trimStart();
  // Skip local command output (CLI-only messages like "Compacted", "Login successful")
  if (head.startsWith('<local-command-stdout>')) {
    return '';
  }
  // Skip local command caveats (SDK-injected wrapper for command context)
  if (head.startsWith('<local-command-caveat>')) {
    return '';
  }
  let cleaned = content;
  // Remove <ide_opened_file> blocks entirely (content included)
  cleaned = cleaned.replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, '');
  // Remove <command-message> blocks entirely (content included)
  cleaned = cleaned.replace(/<command-message>[\s\S]*?<\/command-message>/g, '');
  // Strip <command-name> tags but keep inner text
  cleaned = cleaned.replace(/<\/?command-name>/g, '');
  // Inline <command-args> content onto the command name line: drop the tag and any
  // preceding whitespace, then prefix a single space so "/cmd\n<args>x</args>" -> "/cmd x".
  cleaned = cleaned.replace(/\s*<command-args>([\s\S]*?)<\/command-args>/g, (_, args) => {
    const trimmed = args.trim();
    return trimmed ? ' ' + trimmed : '';
  });
  return cleaned.trim();
}

/**
 * The model a `/model <id>` command record switched to, else undefined. The engine writes
 * that record (after a "not a request" caveat, before its "Set model to …" output) on every
 * model switch — Hammoc's live switch as well as a typed `/model` — so it is a model-switch
 * notice, never something the person said (RU-01.1.2 v2 #15). Only the standalone record
 * that OPENS with the command tags counts, as in {@link cleanCommandTags}; `/model` without
 * an id (the picker) is left to it.
 */
export function modelSwitchOfCommand(content: string): string | undefined {
  const head = content.trimStart();
  if (!head.startsWith('<command-name>') && !head.startsWith('<command-message>')) return undefined;
  if (/<command-name>([\s\S]*?)<\/command-name>/.exec(head)?.[1].trim() !== '/model') return undefined;
  return /<command-args>([\s\S]*?)<\/command-args>/.exec(head)?.[1].trim() || undefined;
}

/** The history row of a model switch ({@link modelSwitchOfCommand}). */
function modelSwitchNotice(m: RawJSONLMessage, model: string, parentId: string | undefined): HistoryMessage {
  return { id: m.uuid, type: 'system', subtype: 'engine-notice', content: '', parentId, timestamp: m.timestamp, notice: { kind: 'model_switch', model } };
}

/**
 * Mark each model-switch notice with whether its model runs at 1M for this session's engine
 * (RU-01.1.2 v2 verify13 신규-B). The id alone cannot say: with 1M off for the engine (a
 * settings file, or the session's learned engine answer) Hammoc sends the bare `sonnet`, which
 * by name alone reads as 1M. Judged like the engine boundary and the context meter — at the
 * project root the engine starts in, for `sessionId`. The root is looked up only when there is
 * a switch to mark.
 */
export async function judgeModelSwitch1M(messages: HistoryMessage[], projectSlug?: string, sessionId?: string): Promise<void> {
  const switches = messages.flatMap((m) => (m.notice?.kind === 'model_switch' ? [m.notice] : []));
  if (switches.length === 0) return;
  const { projectService } = await import('./projectService.js');
  const projectRoot = projectSlug ? await projectService.resolveOriginalPath(projectSlug).catch(() => undefined) : undefined;
  const oneMOptions = engine1MOptions(projectRoot, sessionId);
  for (const notice of switches) {
    const modelOff = isModel1MUnavailable(sessionId, notice.model);
    notice.oneM = effectiveModelIs1M(notice.model, modelOff ? { engine1MDisabled: true } : oneMOptions);
  }
}

/**
 * Transform raw JSONL messages to HistoryMessage format.
 *
 * Key behavior: splits content blocks from a single SDK message into
 * separate HistoryMessages (thinking, text, each tool_use) and merges
 * tool_result blocks back into their corresponding tool_use by ID.
 * This produces an ordering that matches real-time streaming segments.
 *
 * @param raw Array of raw messages (sorted)
 * @returns Array of transformed HistoryMessages for display
 */
function computeBackgroundFlowUuids(raw: RawJSONLMessage[]): Set<string> {
  const byUuid = new Map<string, RawJSONLMessage>();
  for (const m of raw) byUuid.set(m.uuid, m);

  function isTaskNotificationUser(m: RawJSONLMessage): boolean {
    if (m.type !== 'user') return false;
    const content = m.message?.content;
    if (typeof content === 'string') {
      return content.trimStart().startsWith('<task-notification>');
    }
    if (Array.isArray(content)) {
      const first = content.find((c): c is { type: 'text'; text: string } => c.type === 'text');
      return first?.text?.trimStart().startsWith('<task-notification>') ?? false;
    }
    return false;
  }

  // A user row the engine writes inside a flow rather than one that opens it: a tool
  // result (content is tool_result blocks only) or an engine-injected meta row. The walk
  // passes through these to the prompt or notification above (RU-01.1.2 v2 verify24 신규-A).
  function continuesFlow(m: RawJSONLMessage): boolean {
    if (m.isMeta) return true;
    const content = m.message?.content;
    return Array.isArray(content) && content.length > 0 && content.every((c) => c.type === 'tool_result');
  }

  // A person message the engine absorbed mid-turn: a queued_command attachment that is not
  // a completion notification — the same rows the transform below draws as a user bubble.
  // It opens the flow the replies under it belong to, so the walk stops there unmarked
  // instead of passing on to a notification above (RU-01.1.2 v2 verify25 신규-A).
  function isSteeredPersonInput(m: RawJSONLMessage): boolean {
    if (m.type !== 'attachment' || m.attachment?.type !== 'queued_command') return false;
    const prompt = extractTextContent(m.attachment.prompt);
    return prompt.trim() !== '' && parseTaskNotification(prompt) === null;
  }

  const backgroundFlow = new Set<string>();
  for (const m of raw) {
    if (m.type !== 'assistant') continue;
    // Walk up to the nearest user-type ancestor that opened the flow
    const visited = new Set<string>();
    let cursor: string | undefined = m.parentUuid ?? undefined;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const anc = byUuid.get(cursor);
      if (!anc) break;
      if (anc.type === 'user' && !continuesFlow(anc)) {
        if (isTaskNotificationUser(anc)) backgroundFlow.add(m.uuid);
        break;
      }
      if (isSteeredPersonInput(anc)) break;
      cursor = anc.parentUuid ?? undefined;
    }
  }
  return backgroundFlow;
}

/** The engine notice a transcript system record carries (API retry, refusal fallback). */
function engineNoticeOfRecord(m: RawJSONLMessage): EngineNotice | undefined {
  const r = m as unknown as {
    retryAttempt?: number; maxRetries?: number;
    error?: { message?: string; formatted?: string };
    originalModel?: string; fallbackModel?: string;
  };
  switch (m.subtype) {
    case 'api_error':
      return {
        kind: 'api_retry',
        attempt: r.retryAttempt ?? 1,
        maxRetries: r.maxRetries ?? 0,
        errors: [r.error?.formatted || r.error?.message || 'error'],
      };
    case 'model_refusal_fallback':
      return { kind: 'model_fallback', fromModel: r.originalModel, toModel: r.fallbackModel, message: m.content };
    case 'model_refusal_no_fallback':
      return { kind: 'model_refusal', model: r.originalModel, message: m.content };
    default:
      return undefined;
  }
}

/** Fill what the first mark of a refusal fallback left out from the second. */
function mergeFallback(
  into: Extract<EngineNotice, { kind: 'model_fallback' }>,
  from: Extract<EngineNotice, { kind: 'model_fallback' }>,
): void {
  into.fromModel ??= from.fromModel;
  into.toModel ??= from.toModel;
  into.message ??= from.message;
}

export function transformToHistoryMessages(raw: RawJSONLMessage[], projectSlug?: string, sessionId?: string): HistoryMessage[] {
  const results: HistoryMessage[] = [];
  // Map tool_use block id → index in results (for merging tool_results)
  const toolUseIndexMap = new Map<string, number>();

  // Precompute: UUIDs of messages whose nearest user-type ancestor is a
  // task-notification injected by the SDK (e.g. Bash run_in_background results).
  // Assistant replies that descend from such a task-notification run in parallel
  // to the main user conversation — client paints them in a different card color
  // so the reader can tell the threads apart.
  const backgroundFlowUuids = computeBackgroundFlowUuids(raw);

  // Engine notices (API retries, refusal fallbacks) by row id
  const noticeById = new Map<string, EngineNotice>();
  // The refusal fallback of the current turn: the engine marks it twice (a fallback
  // block where the answer starts, a detailed record after) — one notice.
  let turnFallback: Extract<EngineNotice, { kind: 'model_fallback' }> | undefined;
  // RU-03.1 v2 #31: whether the current turn already has its stop card (two
  // markers in a row — a tool interrupt then the turn's — are one stop).
  let turnAbortCarded = false;

  // Redirect map: when a message is skipped (non-display type, isMeta, empty
  // content), record uuid → parentUuid so that its children's parentId resolves
  // to the nearest included ancestor. Without this, children of skipped messages
  // become orphan roots in the client tree, breaking the conversation chain.
  const skippedRedirect = new Map<string, string | undefined>();

  function resolveParentId(parentUuid: string | null | undefined): string | undefined {
    if (!parentUuid) return undefined;
    let id: string | undefined = parentUuid;
    const visited = new Set<string>();
    while (id && skippedRedirect.has(id)) {
      if (visited.has(id)) return undefined; // cycle → treat as root
      visited.add(id);
      id = skippedRedirect.get(id);
    }
    return id;
  }

  for (const m of raw) {
    // Skip non-display types and meta messages, but record redirect so children
    // can resolve to the nearest included ancestor.
    const isDisplayType = ['user', 'assistant', 'tool_use', 'tool_result', 'queue-operation', 'system', 'attachment'].includes(m.type);
    if (!isDisplayType || m.isMeta) {
      skippedRedirect.set(m.uuid, m.parentUuid ?? undefined);
      continue;
    }

    // Track whether this message produces any visible output.
    const resultsBefore = results.length;

    // Resolve parentId through redirect chain (handles skipped ancestors)
    const parentId = resolveParentId(m.parentUuid);

    // Handle system messages (e.g., compact_boundary)
    if (m.type === 'system') {
      if (m.subtype === 'compact_boundary') {
        results.push({
          id: m.uuid,
          type: 'system',
          subtype: 'compact_boundary',
          content: m.content || 'Conversation compacted',
          parentId,
          timestamp: m.timestamp,
        });
      }
      const notice = engineNoticeOfRecord(m);
      const previous = parentId ? noticeById.get(parentId) : undefined;
      if (notice?.kind === 'api_retry' && previous?.kind === 'api_retry') {
        // A run of retries folds into the first one's row
        previous.attempt = notice.attempt;
        previous.maxRetries = notice.maxRetries;
        previous.errors.push(...notice.errors);
      } else if (notice?.kind === 'model_fallback' && turnFallback) {
        mergeFallback(turnFallback, notice);
      } else if (notice) {
        results.push({ id: m.uuid, type: 'system', subtype: 'engine-notice', content: '', parentId, timestamp: m.timestamp, notice });
        noticeById.set(m.uuid, notice);
        if (notice.kind === 'model_fallback') turnFallback = notice;
      }
      // Non-compact_boundary system messages: skip with redirect
      if (results.length === resultsBefore) {
        skippedRedirect.set(m.uuid, m.parentUuid ?? undefined);
      }
      continue;
    }

    // Mid-turn steered message: the engine records a stdin user message it
    // absorbed into the RUNNING turn as an `attachment` row of type
    // 'queued_command' (bracketed by queue-operation enqueue/remove with
    // reason 'absorbed_mid_turn') — never as a `user` row. Surface it as the
    // user bubble it was; without this the steered message vanishes from the
    // transcript on the turn-end authoritative reload. Every other attachment
    // flavor keeps the skip-with-redirect behavior it always had.
    if (m.type === 'attachment') {
      const att = m.attachment;
      // The prompt is a string or a content-block array — read both the same way.
      const prompt = att?.type === 'queued_command' ? extractTextContent(att.prompt) : '';
      if (prompt.trim()) {
        // A queued_command attachment carries TWO different payloads: a steered
        // user message, or an SDK background-task completion notification that
        // was injected through the same queue. For chain/queue injections the
        // attachment row is the ONLY record of the notification in the active
        // branch (the queue-operation rows have no uuid and never make it into
        // the tree), so render it as the same card the live stream painted —
        // promoting it to a user bubble would show the raw XML as if typed.
        const taskNotif = parseTaskNotification(prompt);
        if (taskNotif) {
          results.push({
            id: m.uuid,
            type: 'task_notification',
            content: taskNotif.summary,
            timestamp: m.timestamp,
            parentId,
            taskStatus: taskNotif.status,
            taskSummary: taskNotif.summary,
            taskToolUseId: taskNotif.toolUseId,
          });
        } else {
          results.push({
            id: m.uuid,
            type: 'user',
            content: prompt,
            timestamp: m.timestamp,
            parentId,
          });
        }
      }
      if (results.length === resultsBefore) {
        skippedRedirect.set(m.uuid, m.parentUuid ?? undefined);
      }
      continue;
    }

    // Handle queue-operation task notifications
    if (m.type === 'queue-operation' && m.content) {
      const taskNotif = parseTaskNotification(m.content);
      if (taskNotif) {
        results.push({
          id: m.uuid || `task-notif-${results.length}`,
          type: 'task_notification',
          content: taskNotif.summary,
          timestamp: m.timestamp,
          parentId,
          taskStatus: taskNotif.status,
          taskSummary: taskNotif.summary,
          taskToolUseId: taskNotif.toolUseId,
        });
      }
      continue;
    }

    if (m.type === 'assistant') {
      const messageContent = m.message?.content;
      const isBackgroundFlow = backgroundFlowUuids.has(m.uuid) ? true : undefined;

      if (Array.isArray(messageContent)) {
        // Split content blocks into separate HistoryMessages.
        // The first emitted fragment uses m.uuid as its id so that child
        // messages whose parentId references this raw uuid can resolve it.
        let thinkingContent: string | undefined;
        let firstFragmentEmitted = false;

        for (const block of messageContent) {
          if (block.type === 'thinking') {
            thinkingContent = (block as ThinkingContentBlock).thinking;
          } else if (block.type === 'text') {
            const text = (block as TextContentBlock).text;
            // Skip empty / "(no content)" / interrupt-filler placeholder text
            if (text.trim() && text.trim() !== '(no content)' && !isInterruptFillerText(text)) {
              const id = !firstFragmentEmitted ? m.uuid : `${m.uuid}-text-${results.length}`;
              firstFragmentEmitted = true;
              results.push({
                id,
                type: 'assistant',
                content: text,
                timestamp: m.timestamp,
                parentId,
                thinking: thinkingContent,
                isBackgroundFlow,
              });
              thinkingContent = undefined;
            }
          } else if ((block as { type: string }).type === 'fallback') {
            // A refusal answered by a fallback model (the block type is not in ContentBlock)
            const { from, to } = block as unknown as { from?: { model?: string }; to?: { model?: string } };
            const notice: EngineNotice = { kind: 'model_fallback', fromModel: from?.model, toModel: to?.model };
            if (turnFallback) {
              mergeFallback(turnFallback, notice);
            } else {
              const id = !firstFragmentEmitted ? m.uuid : `${m.uuid}-fallback`;
              firstFragmentEmitted = true;
              results.push({ id, type: 'system', subtype: 'engine-notice', content: '', timestamp: m.timestamp, parentId, notice });
              turnFallback = notice;
            }
          } else if (block.type === 'tool_use') {
            const toolBlock = block as ToolUseContentBlock;
            const idx = results.length;
            const id = !firstFragmentEmitted ? m.uuid : `${m.uuid}-tool-${toolBlock.id}`;
            firstFragmentEmitted = true;
            results.push({
              id,
              type: 'tool_use',
              content: `Calling ${toolBlock.name}`,
              timestamp: m.timestamp,
              parentId,
              toolName: toolBlock.name,
              toolInput: toolBlock.input,
              toolUseId: toolBlock.id,
              thinking: thinkingContent,
              isBackgroundFlow,
            });
            toolUseIndexMap.set(toolBlock.id, idx);
            thinkingContent = undefined;
          }
        }

        // If only thinking with no text/tool, create thinking-only message
        if (thinkingContent) {
          const id = !firstFragmentEmitted ? m.uuid : `${m.uuid}-thinking`;
          results.push({
            id,
            type: 'assistant',
            content: '',
            timestamp: m.timestamp,
            parentId,
            thinking: thinkingContent,
            isBackgroundFlow,
          });
        }
      } else {
        // Simple string content
        const text = extractTextContent(messageContent);
        if (text.trim() && text.trim() !== '(no content)' && !isInterruptFillerText(text)) {
          results.push({
            id: m.uuid,
            type: 'assistant',
            content: text,
            timestamp: m.timestamp,
            parentId,
            isBackgroundFlow,
          });
        }
      }
    } else if (m.type === 'user') {
      const messageContent = m.message?.content;
      if (!Array.isArray(messageContent) || !messageContent.some((b) => b.type === 'tool_result')) {
        turnFallback = undefined;
      }

      // RU-03.1 v2 #31: a person's stop leaves its marker as a user row (alone, or
      // in the same row as a denied tool's result). The marker is no one's bubble,
      // but it is the record that the turn was stopped — restore the stop card in
      // its place, once per turn.
      if (isClaudeUserStopMarker(extractTextContent(messageContent))) {
        if (!turnAbortCarded) results.push(transcriptAbortCard(m.uuid, m.timestamp, parentId));
        turnAbortCarded = true;
      }

      if (Array.isArray(messageContent)) {
        // Merge each tool_result into its corresponding tool_use
        const toolResultBlocks = messageContent.filter(
          (b): b is ToolResultContentBlock => b.type === 'tool_result'
        );

        for (const block of toolResultBlocks) {
          const toolUseId = block.tool_use_id;
          const idx = toolUseIndexMap.get(toolUseId);
          if (idx !== undefined) {
            // Agent / SendMessage / MCP results are recorded as a text-block array
            const rawContent = extractTextContent(block.content as string | ContentBlock[]);
            const resultContent = sanitizeToolResultContent(rawContent);
            // A task tool reports its failure only in the line's structured result (no is_error).
            const isError = ((block as unknown as { is_error?: boolean }).is_error ?? false)
              || isFailedTaskToolResult(m.toolUseResult);
            // AskUserQuestion: the engine records the picked answers beside the result
            const answers = results[idx].toolName === 'AskUserQuestion' && !isError
              ? (m.toolUseResult as { answers?: unknown } | undefined)?.answers
              : undefined;
            const hasAnswers = !!answers && typeof answers === 'object' && !Array.isArray(answers)
              && Object.keys(answers).length > 0;
            results[idx].toolResult = {
              success: !isError,
              output: isError ? undefined : resultContent,
              error: isError ? resultContent : undefined,
              ...(hasAnswers && { answers: answers as Record<string, string | string[]> }),
            };
            // Compute tool execution duration from timestamp diff
            const toolUseTs = new Date(results[idx].timestamp).getTime();
            const toolResultTs = new Date(m.timestamp).getTime();
            if (toolUseTs && toolResultTs && toolResultTs > toolUseTs) {
              results[idx].toolDuration = toolResultTs - toolUseTs;
            }
          }
        }

        // If user message has text content (not just tool_results), create user message
        if (toolResultBlocks.length === 0) {
          const textContent = extractTextContent(messageContent);
          // Check for SDK-inserted task notification
          const taskNotif = parseTaskNotification(textContent);
          const switchedTo = modelSwitchOfCommand(textContent);
          if (switchedTo) {
            results.push(modelSwitchNotice(m, switchedTo, parentId));
          } else if (taskNotif) {
            results.push({
              id: m.uuid,
              type: 'task_notification',
              content: taskNotif.summary,
              timestamp: m.timestamp,
              parentId,
              taskStatus: taskNotif.status,
              taskSummary: taskNotif.summary,
              taskToolUseId: taskNotif.toolUseId,
            });
          } else {
            const cleaned = cleanCommandTags(textContent);
            // BS-16 UX-001: peel the saved-path note back off before rendering and
            // turn it back into chips, so a reloaded message matches what was on
            // screen when it was sent. An attachment-only message survives with
            // empty text on purpose — the chips carry it, and dropping it here
            // would make the whole message vanish on reload. An image / PDF block
            // holds it up the same way: a send of attachments with no text carries
            // no text block at all (RU-03.3 v2 #27).
            const { text: noteless, paths: savedTextPaths } = parseTextAttachmentNote(cleaned);
            // A snippet send's screen-language line is engine-only too (RU-10.2.2 v2 verify16 #31).
            const userText = stripHumanLanguageNote(noteless);
            const hasAttachmentBlock = messageContent.some((b) => b.type === 'image' || b.type === 'document');
            if ((userText.trim() || savedTextPaths.length > 0 || hasAttachmentBlock) && !isInterruptFillerText(userText)) {
              const blockImages = extractImages(messageContent, projectSlug, sessionId);
              const images =
                savedTextPaths.length > 0
                  ? [...(blockImages ?? []), ...textAttachmentChips(savedTextPaths)]
                  : blockImages;
              results.push({
                id: m.uuid,
                type: 'user',
                content: userText,
                timestamp: m.timestamp,
                parentId,
                ...(images && { images }),
              });
            }
          }
        }
      } else {
        // Simple string content
        const text = extractTextContent(messageContent);
        // Check for SDK-inserted task notification
        const taskNotif = parseTaskNotification(text);
        const switchedTo = modelSwitchOfCommand(text);
        if (switchedTo) {
          results.push(modelSwitchNotice(m, switchedTo, parentId));
        } else if (taskNotif) {
          results.push({
            id: m.uuid,
            type: 'task_notification',
            content: taskNotif.summary,
            timestamp: m.timestamp,
            parentId,
            taskStatus: taskNotif.status,
            taskSummary: taskNotif.summary,
            taskToolUseId: taskNotif.toolUseId,
          });
        } else {
          const cleaned = cleanCommandTags(text);
          // BS-16 UX-001 — same peel as the block branch above. A text-only
          // attachment send lands here: the file is pulled out of the attachment
          // array before the engine call, so the SDK records a plain-string prompt.
          const { text: noteless, paths: savedTextPaths } = parseTextAttachmentNote(cleaned);
          const userText = stripHumanLanguageNote(noteless);
          if ((userText.trim() || savedTextPaths.length > 0) && !isInterruptFillerText(userText)) {
            const images = savedTextPaths.length > 0 ? textAttachmentChips(savedTextPaths) : undefined;
            results.push({
              id: m.uuid,
              type: 'user',
              content: userText,
              timestamp: m.timestamp,
              parentId,
              ...(images && { images }),
            });
          }
        }
      }
    } else if (m.type === 'tool_use') {
      // Legacy inline tool_use format
      const idx = results.length;
      results.push({
        id: m.uuid,
        type: 'tool_use',
        content: `Calling ${m.toolName}`,
        timestamp: m.timestamp,
        parentId,
        toolName: m.toolName,
        toolInput: m.toolInput,
      });
      // Legacy tool_use doesn't have a block id — use uuid as key
      toolUseIndexMap.set(m.uuid, idx);
    } else if (m.type === 'tool_result') {
      // Legacy inline tool_result format — merge into last unresolved tool_use
      let merged = false;
      for (let i = results.length - 1; i >= 0; i--) {
        if (results[i].type === 'tool_use' && !results[i].toolResult) {
          results[i].toolResult = {
            success: !m.error,
            output: m.result,
            error: m.error,
          };
          // Compute tool execution duration from timestamp diff
          const toolUseTs = new Date(results[i].timestamp).getTime();
          const toolResultTs = new Date(m.timestamp).getTime();
          if (toolUseTs && toolResultTs && toolResultTs > toolUseTs) {
            results[i].toolDuration = toolResultTs - toolUseTs;
          }
          merged = true;
          break;
        }
      }
      // If no matching tool_use found, keep as standalone (error display)
      if (!merged) {
        const content = m.error || m.result || '';
        if (content.trim()) {
          results.push({
            id: m.uuid,
            type: 'tool_result',
            content,
            timestamp: m.timestamp,
            parentId,
            toolResult: {
              success: !m.error,
              output: m.result,
              error: m.error,
            },
          });
        }
      }
    }

    // If this raw message produced no visible output (e.g., empty assistant,
    // user consumed entirely by tool_result merging), register redirect so
    // children's parentId resolves to this message's parent instead.
    if (results.length === resultsBefore) {
      skippedRedirect.set(m.uuid, m.parentUuid ?? undefined);
    }
    // A person's message opens a new turn — its stop gets its own card.
    for (let i = resultsBefore; i < results.length; i++) {
      if (results[i].type === 'user') turnAbortCarded = false;
    }
  }

  return results;
}
