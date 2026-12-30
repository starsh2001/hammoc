/**
 * Line surgery for the Codex image cleanup (ISSUE-196) — pure, no I/O.
 *
 * Codex records every picture a tool returned as an inline base64 data URL inside the
 * tool-output record, and every generated picture a second time as the raw base64
 * `result` of its `image_gen.generation` event (the PNG itself is also saved on disk at
 * `savedPath`). Compaction drops pictures from the model's context but never from the
 * file, so a long screenshot-heavy conversation keeps gigabytes the engine will never
 * send again ([observed] 2026-12-28: a 3.9GB rollout held 3.7GB of pictures).
 *
 * What is cut, and why it is safe:
 * - Tool-output pictures (`function_call_output` / `custom_tool_call_output`) recorded
 *   BEFORE the last `compacted` record: a resume rebuilds the context from that record's
 *   replacement history, so nothing before it reaches the model again. Each picture block
 *   becomes a text block saying it was removed — still a valid content block.
 * - Generated-picture `result` bytes anywhere: the record is a UI event, not model
 *   context, and the same PNG stays at `savedPath` (the caller only asks for the cut when
 *   that file exists). The restored card reads the picture from there.
 * Pictures after the last compaction stay — a resume still sends them to the model.
 *
 * The cut is string surgery on the recorded line, never parse-and-reserialize: Codex
 * writes floats such as `34.0` that a JSON round trip rewrites as `34`, so untouched bytes
 * must stay byte-identical. A quote inside a JSON string is always escaped, so the
 * unescaped block pattern below can only match real structure, never quoted text.
 */
import { buildImageFilename, buildThumbnailFilename } from './imageUtils.js';

/** The text that replaces a removed picture block (the restored card shows it as output). */
export const REMOVED_IMAGE_TEXT = '[Image removed by Hammoc to free disk space]';

const COMPACTION_PREFIX_RE = /^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"compacted"/;
const TOOL_OUTPUT_PREFIX_RE =
  /^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"response_item","payload":\{"type":"(?:custom_tool_call_output|function_call_output)"/;
const ITEM_COMPLETED_PREFIX_RE = /^\{"timestamp":"[^"]*",(?:"ordinal":\d+,)?"type":"event_msg","payload":\{"type":"item_completed"/;
const IMAGE_BLOCK_RE = /\{"type":"input_image","image_url":"data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]*)"(?:,"detail":"[a-z]+")?\}/g;
const DATA_URL_RE = /data:(image\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/g;
const RESULT_KEY = '"result":"';
const GENERATED_RESULT_MIN_CHARS = 1000;
const SAVED_PATH_RE = /"savedPath":"((?:[^"\\]|\\.)*)"/;
const REMOVED_BLOCK = JSON.stringify({ type: 'input_text', text: REMOVED_IMAGE_TEXT });

const isBase64Char = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47 || c === 61;

/**
 * Where the first `"result":"<base64, 1000+ chars>"` value's bytes are — a scan, not a regex:
 * a counted repetition over a megabytes-long run overflows the regex engine's backtracking
 * stack ([observed] 2026-12-29: a 5.7MB generated picture threw "Maximum call stack size
 * exceeded", failing its whole record).
 */
function generatedResultSpan(line: string): { start: number; end: number } | null {
  let from = 0;
  for (;;) {
    const key = line.indexOf(RESULT_KEY, from);
    if (key === -1) return null;
    const start = key + RESULT_KEY.length;
    let end = start;
    while (end < line.length && isBase64Char(line.charCodeAt(end))) end++;
    if (end - start >= GENERATED_RESULT_MIN_CHARS && line.charCodeAt(end) === 34) return { start, end };
    from = start;
  }
}

/** True when the line is a top-level `compacted` record. */
export function isCompactionLine(line: string): boolean {
  return COMPACTION_PREFIX_RE.test(line);
}

/** The `savedPath` of a generated-picture event line, or null for any other line. */
export function generatedImageSavedPath(line: string): string | null {
  if (!ITEM_COMPLETED_PREFIX_RE.test(line) || !line.includes('"kind":"image_gen.generation"')) return null;
  const m = SAVED_PATH_RE.exec(line);
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return null;
  }
}

export interface TrimLineResult {
  line: string;
  /** Pictures cut from a tool output. */
  imagesRemoved: number;
  /** A generated picture's `result` bytes were cut. */
  generatedStripped: boolean;
  /** Session image-store filenames (picture + thumbnail) of the pictures cut from tool outputs. */
  removedFiles: string[];
}

/**
 * Cut what is safe to cut from one rollout line. `beforeLastCompaction` says whether the
 * line precedes the file's last `compacted` record; `generatedFileExists` answers whether a
 * generated picture's saved PNG is still on disk. A line whose edited form would not parse
 * is returned unchanged — the guard that keeps a surprise in the record shape from ever
 * writing a broken line.
 */
export function trimRolloutLine(
  line: string,
  beforeLastCompaction: boolean,
  generatedFileExists: (savedPath: string) => boolean,
): TrimLineResult {
  const unchanged: TrimLineResult = { line, imagesRemoved: 0, generatedStripped: false, removedFiles: [] };
  let out = line;
  let imagesRemoved = 0;
  let generatedStripped = false;
  const removedFiles: string[] = [];

  if (beforeLastCompaction && TOOL_OUTPUT_PREFIX_RE.test(line) && line.includes('"type":"input_image"')) {
    out = out.replace(IMAGE_BLOCK_RE, (_block, mime: string, data: string) => {
      imagesRemoved++;
      const file = buildImageFilename(data, mime);
      const thumb = buildThumbnailFilename(data, mime);
      if (file) removedFiles.push(file);
      if (thumb) removedFiles.push(thumb);
      return REMOVED_BLOCK;
    });
  }

  const savedPath = generatedImageSavedPath(line);
  if (savedPath && generatedFileExists(savedPath)) {
    const span = generatedResultSpan(out);
    if (span) {
      out = out.slice(0, span.start) + out.slice(span.end);
      generatedStripped = true;
    }
  }

  if (out === line) return unchanged;
  try {
    JSON.parse(out);
  } catch {
    return unchanged;
  }
  return { line: out, imagesRemoved, generatedStripped, removedFiles };
}

/**
 * Session image-store filenames of every picture a (trimmed) line still carries, plus the
 * generated picture its event names — the copies the image store must keep. A generated
 * picture's file is named after its original bytes, which are the bytes of the cut `result`.
 */
export function keptImageFiles(originalLine: string, trimmedLine: string, into: Set<string>): void {
  if (trimmedLine.includes('data:image/')) {
    for (const m of trimmedLine.matchAll(DATA_URL_RE)) {
      const file = buildImageFilename(m[2], m[1]);
      const thumb = buildThumbnailFilename(m[2], m[1]);
      if (file) into.add(file);
      if (thumb) into.add(thumb);
    }
  }
  if (originalLine.includes('"kind":"image_gen.generation"')) {
    const span = generatedResultSpan(originalLine);
    if (span) {
      const data = originalLine.slice(span.start, span.end);
      const file = buildImageFilename(data, 'image/png');
      const thumb = buildThumbnailFilename(data, 'image/png');
      if (file) into.add(file);
      if (thumb) into.add(thumb);
    }
  }
}
