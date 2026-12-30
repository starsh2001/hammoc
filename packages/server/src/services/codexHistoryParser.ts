/**
 * Codex rollout JSONL → HistoryMessage[] (Epic 41, Story 41.3 Task 9).
 *
 * Parses the Codex canonical session store
 * (`~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<threadId>.jsonl`, envelope
 * `{timestamp, type, payload}` — 41.1 [observed]) into the flat linear
 * transcript Hammoc renders. Mirrors historyParser.ts's merge-by-id shape:
 * tool calls become STANDALONE `tool_use` HistoryMessages and their results
 * merge onto the matching message's `toolResult` by call_id — HistoryMessage
 * has no toolCalls array.
 *
 * Line handling:
 * - `response_item:message` role assistant  → assistant HistoryMessage
 * - `response_item:message` role user       → user HistoryMessage, ONLY for real
 *   user prompts. Codex injects context wrappers as user-role items (AGENTS.md
 *   instructions, permission instructions). Ordinary author text is preserved;
 *   legacy `event_msg:user_message` and native completed `UserMessage` events
 *   confirm prompts that happen to look exactly like an injected wrapper.
 *   Attachment-bearing prompts (BS-14 [observed]): the upstream appends
 *   `<image name=[Image #1] path="…">` / `</image>` input_text markers and an
 *   `input_image` block (full base64 data URL) beside the prompt text, while
 *   `event_msg:user_message.message` stays the PURE prompt — so the exact-text
 *   match works only on the marker-stripped text. The embedded base64 is the
 *   ORIGINAL file bytes (verified against the send-time fixture), so image refs
 *   restore via the same hash-deterministic filename + lazy-backfill mechanism
 *   as the Claude parser (Story 27.2) — deduping against the file
 *   imageStorageService already wrote at send time.
 * - `response_item:message` role developer  → skipped (system-injected)
 * - `response_item:function_call`           → tool_use HistoryMessage (id = call_id),
 *   under the name the live stream gives the same action (restoreCallVocabulary)
 * - `response_item:custom_tool_call`        → tool_use HistoryMessage. Records
 *   named `exec` (cli ≥0.144.5 harness dialect) are UNWRAPPED back into the
 *   0.107-era restore vocabulary when the program does exactly one thing —
 *   see unwrapExecHarnessCall.
 * - `response_item:function_call_output`    → merged into the tool_use's toolResult.
 *   `output` is usually a string, but image-producing tools (`imagegen`) answer
 *   with a CONTENT-BLOCK ARRAY carrying the picture inline as a data URL — those
 *   are split into readable text + stored image refs (see parseToolOutputBlocks).
 * - `response_item:reasoning`               → skipped (encrypted_content is opaque
 *   by design — no placeholders pretending to be content)
 * - `session_meta` / `turn_context` / `event_msg` → not displayed as messages.
 *   `event_msg` carries real-prompt confirmations, native tool items
 *   (restoreNativeItem) and the ONLY full copy of a generated image (ISSUE-136 — the
 *   imagegen tool's own output record keeps just a truncated base64 fragment),
 *   which becomes its own tool card the way the live stream renders it.
 *
 * Linear transcript — no parentUuid tree, no branch points.
 *
 * Forked threads: since cli 0.159.3 a `thread/fork` rollout no longer copies
 * its source — it holds the fork's own `session_meta` (`forked_from_id` + a
 * `history_base` cut point into the source file) and only the fork's own
 * turns. The restored transcript is therefore the source's prefix up to the
 * cut (recursively, for a fork of a fork) followed by the fork's file — see
 * resolveCodexForkAncestry (RU-08 v2 #1 / ISSUE-171).
 */

import { createReadStream, promises as fsp } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import readline from 'readline';
import { parseTextAttachmentNote, type EngineNotice, type HistoryMessage, type ImageRef } from '@hammoc/shared';
import { textAttachmentChips } from '../utils/textAttachmentChips.js';
import { stripHumanLanguageNote } from '../utils/humanLanguageNote.js';
import {
  codexImageRefFromBase64,
  codexImageRefFromDataUrl,
  codexImageRefFromFile,
  codexUnreadImageRef,
  type CodexImageContext,
} from '../utils/codexImageRef.js';
import { codexToolFailureReason } from '../utils/codexErrors.js';
import { transcriptAbortCard } from '../utils/transcriptAbortCard.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('codexHistoryParser');

export type { CodexImageContext };

/**
 * An answer the engine marked to be hidden or blocked — `agentMessage.moderation.display`
 * (Codex 0.177+: live `item/completed` and the rollout's `item_completed` AgentMessage carry
 * the same shape; `mode` `hide` = replace with a wellbeing helpline, `block` = withhold for
 * `reason.kind` `protection` / `cyber`). Null for `show` or no moderation — the answer stands.
 */
export function answerWithheldNotice(moderation: unknown): Extract<EngineNotice, { kind: 'answer_withheld' }> | null {
  if (!moderation || typeof moderation !== 'object') return null;
  const display = (moderation as { display?: unknown }).display;
  if (!display || typeof display !== 'object') return null;
  const { mode, reason } = display as { mode?: unknown; reason?: unknown };
  if (mode === 'hide') return { kind: 'answer_withheld', mode: 'hide' };
  if (mode !== 'block') return null;
  const kind = reason && typeof reason === 'object' ? (reason as { kind?: unknown }).kind : undefined;
  return { kind: 'answer_withheld', mode: 'block', ...(typeof kind === 'string' && kind && { reason: kind }) };
}

interface RolloutLine {
  timestamp: string;
  type: string;
  /** 0-based record position, present in modern rollouts — position-independent id source. */
  ordinal?: number;
  payload?: Record<string, unknown>;
}

interface RolloutContentBlock {
  type?: string;
  text?: string;
  image_url?: string;
}

/** Join the text blocks of a rollout message payload. */
function textOf(payload: Record<string, unknown>): string {
  const content = payload.content;
  if (!Array.isArray(content)) return '';
  return (content as RolloutContentBlock[])
    .filter((b) => typeof b?.text === 'string' && (b.type === 'input_text' || b.type === 'output_text'))
    .map((b) => b.text as string)
    .join('\n');
}

/** Image-wrapper markers the upstream inserts around localImage inlining (BS-14 [observed]):
 *  `<image name=[Image #1] path="C:\…\file.png">` … `</image>`. */
const IMAGE_WRAPPER_OPEN_RE = /^<image\b[^>]*>$/;
const IMAGE_WRAPPER_PATH_RE = /path="([^"]+)"/;

/**
 * Walk a USER message's content blocks, separating the real prompt text from
 * attachment artifacts:
 * - `input_image` blocks → collected (data URL + display name from the
 *   preceding wrapper's path basename, when present);
 * - wrapper markers and any input_text BETWEEN them (upstream substitution
 *   text such as "image content omitted because it could not be processed")
 *   → excluded from the text, so the event_msg exact-match survives;
 * - a wrapper that closes with NO `input_image` inside → the engine dropped that
 *   attachment unread ([observed] a 1×1 PNG, a PDF, a missing path) — collected
 *   by its wrapper path so the chip survives, marked unread (RU-08 v2 #28).
 */
type UserContentImage = { dataUrl: string; name?: string } | { unreadPath: string; name: string };

function parseUserContent(payload: Record<string, unknown>): {
  text: string;
  images: UserContentImage[];
} {
  const content = payload.content;
  if (!Array.isArray(content)) return { text: '', images: [] };
  const textParts: string[] = [];
  const images: UserContentImage[] = [];
  let insideWrapper = false;
  let wrapperName: string | undefined;
  let wrapperPath: string | undefined;
  let wrapperHasImage = false;
  for (const b of content as RolloutContentBlock[]) {
    if (b?.type === 'input_image' && typeof b.image_url === 'string') {
      images.push({ dataUrl: b.image_url, ...(wrapperName ? { name: wrapperName } : {}) });
      wrapperHasImage = true;
      continue;
    }
    if (typeof b?.text !== 'string' || (b.type !== 'input_text' && b.type !== 'output_text')) continue;
    if (IMAGE_WRAPPER_OPEN_RE.test(b.text)) {
      insideWrapper = true;
      wrapperPath = b.text.match(IMAGE_WRAPPER_PATH_RE)?.[1];
      wrapperName = wrapperPath?.split(/[\\/]/).pop();
      wrapperHasImage = false;
      continue;
    }
    if (b.text === '</image>') {
      if (insideWrapper && !wrapperHasImage && wrapperPath && wrapperName) {
        images.push({ unreadPath: wrapperPath, name: wrapperName });
      }
      insideWrapper = false;
      wrapperName = undefined;
      wrapperPath = undefined;
      continue;
    }
    if (insideWrapper) continue;
    textParts.push(b.text);
  }
  return { text: textParts.join('\n'), images };
}

/**
 * Rebuild a URL-based ImageRef from a rollout-embedded data URL — the Claude
 * parser's extractImages mechanism (Story 27.2), applied to the codex store.
 * The hash filename is deterministic over the base64 payload, and the rollout
 * embeds the ORIGINAL file bytes, so for Hammoc-origin sends this resolves to
 * the very file imageStorageService.storeImages wrote (no duplicate write);
 * foreign rollouts get the file materialized by the shared helper.
 */
function buildCodexImageRef(
  dataUrl: string,
  name: string | undefined,
  ctx: CodexImageContext,
  sessionId: string,
  index: number
): ImageRef | null {
  return codexImageRefFromDataUrl(dataUrl, name || `image-${index}`, ctx, sessionId);
}

/**
 * Restored tool outputs are capped. Codex records tool output VERBATIM in the
 * rollout — a playthrough harness answering with multi-megabyte logs produces
 * multi-MB single lines, and restoring those uncapped is what ballooned one
 * transcript to 537MB and the parse of it to a multi-minute event-loop stall
 * (2026-09-13 outage). The live stream shows the full output while the turn
 * runs; the RESTORED transcript keeps the head plus an honest truncation note.
 */
const MAX_RESTORED_TOOL_OUTPUT_CHARS = 100_000;

function capToolOutput(output: string): string {
  if (output.length <= MAX_RESTORED_TOOL_OUTPUT_CHARS) return output;
  return `${output.slice(0, MAX_RESTORED_TOOL_OUTPUT_CHARS)}\n… [restored transcript truncated: ${output.length} chars total]`;
}

/** An aborted call ran nothing, or was cut off — never a success ([observed]
 *  0.164.0: `aborted by user after 8.5s` on Stop, `Wall time: 20.2 seconds` +
 *  `aborted by user` for a denied unified-exec command, `aborted before
 *  dispatch` for a call the stopped turn never started). */
const ABORTED_OUTPUT_RE = /^(?:Wall time: [\d.]+ seconds\s+)?aborted (?:by user|before dispatch)\b/;
/** The part of those that ran something: its command was cut off, not never started. */
const CUT_OFF_OUTPUT_RE = /^(?:Wall time: [\d.]+ seconds\s+)?aborted by user\b/;
/** Unified exec's own exit line ([observed] 0.164.0 `exec_command` output). */
const PROCESS_EXIT_RE = /^Process exited with code (-?\d+)\s*$/m;
/** A code-mode program that printed the unified-exec result object
 *  ([observed] 0.164.0 `text(await tools.exec_command({cmd}))`). */
const EXEC_RESULT_JSON_RE = /\{"chunk_id":"[^"]*","wall_time_seconds":[-\d.eE+]+,"exit_code":(-?\d+)/;
/** A code-mode program that ended in an exception ([observed] 0.164.0: the
 *  program output's first line is its ending — `Script completed` or
 *  `Script failed`, the latter followed by `Script error: TypeError: …`). */
const SCRIPT_FAILED_RE = /^Script failed\b/;
/** Refusals Codex records as an MCP call's output ([observed] 0.164.0). */
const MCP_REFUSAL_RE = /(?:^|\n)(?:MCP tool call requires approval, but approval policy is never|user rejected MCP tool call)/;

/** Derive success + output from a function_call_output / custom_tool_call_output payload.
 *  Observed shell format: "Exit code: 0\nWall time: …\nOutput:\n…".
 *  Observed custom (apply_patch) format: a JSON string
 *  `{"output":"Success. Updated the following files:\n…","metadata":{"exit_code":0,…}}`.
 *  `toolName` is the restored card's: a shell card also reads unified exec's exit
 *  code, an MCP card the refusals Codex records as its output. */
function parseFunctionCallOutput(output: string, toolName?: string): { success: boolean; output: string } {
  if (ABORTED_OUTPUT_RE.test(output) || SCRIPT_FAILED_RE.test(output)) return { success: false, output };
  if (output.startsWith('{')) {
    try {
      const parsed = JSON.parse(output) as { output?: unknown; exit_code?: unknown; metadata?: { exit_code?: unknown } };
      if (typeof parsed.output === 'string') {
        const exitCode = parsed.metadata?.exit_code ?? parsed.exit_code;
        return { success: typeof exitCode === 'number' ? exitCode === 0 : true, output: parsed.output };
      }
    } catch {
      /* not the JSON envelope — fall through to the text format */
    }
  }
  const exitMatch = output.match(/^Exit code:\s*(-?\d+)/)
    ?? (toolName === 'shell_command' ? output.match(PROCESS_EXIT_RE) ?? output.match(EXEC_RESULT_JSON_RE) : null);
  if (exitMatch) return { success: exitMatch[1] === '0', output };
  return { success: !(toolName === 'mcp_tool_call' && MCP_REFUSAL_RE.test(output)), output };
}

/**
 * Codex's blocking question restores as the card a Claude question restores as.
 * [observed] 0.159.3: `request_user_input` arguments are
 * `{questions:[{id, header, question, options:[{label, description}]}]}` (Claude's
 * AskUserQuestion input shape plus `id`) and its output is
 * `{"answers":{"<id>":{"answers":[…]}}}` — re-keyed here by question text, as the
 * Claude parser records them. An output without picks (the turn stopped, or nobody
 * was there to answer) is an unanswered card — [observed] 0.164.0 records a
 * question the turn stopped on as the bare string `aborted by user after 8.5s`,
 * not as empty picks. Only an output of those shapes converts: a refused call
 * ("request_user_input is unavailable in Default mode") stays a plain tool card.
 */
function restoreBlockingQuestion(target: HistoryMessage, output: string): void {
  let byId: unknown;
  if (ABORTED_OUTPUT_RE.test(output)) {
    byId = {};
  } else {
    try {
      byId = (JSON.parse(output) as { answers?: unknown })?.answers;
    } catch {
      return;
    }
  }
  if (!byId || typeof byId !== 'object' || Array.isArray(byId)) return;
  const questions = Array.isArray(target.toolInput?.questions)
    ? (target.toolInput.questions as Array<{ id?: unknown; question?: unknown }>)
    : [];
  const answers: Record<string, string | string[]> = {};
  for (const q of questions) {
    const picked = (byId as Record<string, { answers?: unknown } | undefined>)[String(q.id)]?.answers;
    const list = Array.isArray(picked) ? picked.map(String).filter(Boolean) : [];
    if (typeof q.question === 'string' && list.length > 0) answers[q.question] = list.length === 1 ? list[0] : list;
  }
  target.toolName = 'AskUserQuestion';
  target.toolResult = Object.keys(answers).length > 0
    ? { success: true, output, answers }
    : { success: false, error: output };
}

// ---------------------------------------------------------------------------
// Exec-harness unwrap (cli ≥0.144.5 rollouts — contract change log 2026-09-09)
// ---------------------------------------------------------------------------
//
// Newer rollouts persist BOTH shell runs and file edits as one
// `custom_tool_call` named `exec` whose `input` is a JS harness program STRING:
//   `const r = await tools.shell_command({"command":"…","workdir":"…"}); text(r…)`
//   `text(await tools.apply_patch("*** Begin Patch\n…"))`
// Restored as-is, every such card reads "exec" with a program body — no
// Command/File Change label, no command line, no patch diff. When the program
// does exactly ONE recognizable thing, unwrap it back into the 0.107-era
// restore vocabulary the UI already renders (`shell_command` / `apply_patch`).
// A program that does more than one thing (or defeats the static scan) stays
// `exec`: a generic card is honest, a wrong-vocabulary card is not.

interface HarnessScan {
  /** Decoded contents of statically-known string literals (no `${…}`). */
  literals: string[];
  /** `tools.<name>(` call sites found in CODE regions (not strings/comments). */
  calls: Array<{ name: string; parenIndex: number }>;
}

/**
 * Read one JS string literal starting at `start` (a quote char). Returns the
 * decoded value, the index AFTER the closing quote, and `tainted` when the
 * content is not statically known (template substitution / unterminated).
 */
function readStringLiteral(src: string, start: number): { value: string; end: number; tainted: boolean } {
  const quote = src[start];
  let out = '';
  let tainted = false;
  let i = start + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      const nxt = src[i + 1];
      if (nxt === undefined) {
        i++;
        break;
      }
      if (nxt === 'n') out += '\n';
      else if (nxt === 't') out += '\t';
      else if (nxt === 'r') out += '\r';
      else if (nxt === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16));
        i += 6;
        continue;
      } else out += nxt; // \" \' \` \\ \/ … → the char itself
      i += 2;
      continue;
    }
    if (quote === '`' && c === '$' && src[i + 1] === '{') {
      // Substitution — the value is not statically known. Skip to the matching
      // close brace (shallow counter keeps the scanner aligned in practice).
      tainted = true;
      let depth = 1;
      i += 2;
      while (i < src.length && depth > 0) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') depth--;
        i++;
      }
      continue;
    }
    if (c === quote) return { value: out, end: i + 1, tainted };
    out += c;
    i++;
  }
  return { value: out, end: i, tainted: true }; // unterminated
}

/** Walk the program once, collecting string literals and tools.* call sites. */
function scanHarnessProgram(program: string): HarnessScan {
  const literals: string[] = [];
  const calls: HarnessScan['calls'] = [];
  let i = 0;
  while (i < program.length) {
    const c = program[i];
    if (c === '/' && program[i + 1] === '/') {
      const nl = program.indexOf('\n', i + 2);
      i = nl === -1 ? program.length : nl + 1;
      continue;
    }
    if (c === '/' && program[i + 1] === '*') {
      const end = program.indexOf('*/', i + 2);
      i = end === -1 ? program.length : end + 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const lit = readStringLiteral(program, i);
      if (!lit.tainted) literals.push(lit.value);
      i = lit.end;
      continue;
    }
    if (c === 't' && program.startsWith('tools.', i)) {
      const m = /^tools\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(program.slice(i));
      if (m) {
        calls.push({ name: m[1], parenIndex: i + m[0].length - 1 });
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return { literals, calls };
}

/** Balanced-paren slice of a call's argument list; string-aware. */
function readCallArguments(src: string, parenIndex: number): string | null {
  let depth = 0;
  let i = parenIndex;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      i = readStringLiteral(src, i).end;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return src.slice(parenIndex + 1, i);
    }
    i++;
  }
  return null;
}

/**
 * Pull one statically-known string property out of a JS object-literal
 * argument. Models often write `{\n  command: "rg -n …"\n}` — unquoted keys
 * and newlines, valid JS but not JSON — so JSON.parse alone loses those.
 * Template values with substitutions are rejected (not statically known).
 */
function extractObjectLiteralStringProp(argText: string, key: string): string | null {
  const m = new RegExp(`(?:^|[{,\\s])["']?${key}["']?\\s*:\\s*`).exec(argText);
  if (!m) return null;
  const valueStart = m.index + m[0].length;
  const quote = argText[valueStart];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  const lit = readStringLiteral(argText, valueStart);
  return lit.tainted ? null : lit.value;
}

const PATCH_BEGIN = '*** Begin Patch';
const PATCH_END = '*** End Patch';


/** The unified-exec shell tool (cli 0.164.0 — `exec_command({cmd, workdir, …})`)
 *  restores under the older `shell_command({command, workdir})` vocabulary the
 *  client already renders as a Command card with its command line. */
const SHELL_TOOLS: ReadonlyMap<string, string> = new Map([['shell_command', 'command'], ['exec_command', 'cmd']]);

/** `mcp__<server>__<tool>` — the name a code-mode program calls an MCP tool by. */
function splitMcpToolName(name: string): { server: string; tool: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? { server: m[1], tool: m[2] } : null;
}

/** A call argument as data: strict JSON when it is, else its source text. */
function callArgumentValue(argText: string): unknown {
  try {
    return JSON.parse(argText.trim());
  } catch {
    return argText.trim();
  }
}

/** One statically-known string prop of a call's object-literal argument. */
function staticCallProp(argText: string, key: string): string | null {
  try {
    const parsed = JSON.parse(argText.trim()) as Record<string, unknown>;
    return parsed && typeof parsed === 'object' && typeof parsed[key] === 'string' ? (parsed[key] as string) : null;
  } catch {
    // Not strict JSON (unquoted keys / multiline object literal) — pull the
    // prop directly. A dynamic value (template substitution) comes back null.
    return extractObjectLiteralStringProp(argText, key);
  }
}

/**
 * Map a single-purpose exec harness program back to the restore vocabulary.
 * Returns null when no single vocabulary is honest (mixed/multiple/opaque).
 * Exported for direct unit testing.
 */
export function unwrapExecHarnessCall(
  program: string
): { name: 'shell_command' | 'apply_patch' | 'mcp_tool_call' | 'image_view'; input: Record<string, unknown> } | null {
  if (!program.includes('tools.')) return null;
  const { literals, calls } = scanHarnessProgram(program);
  const envelopes = literals.filter((l) => l.includes(PATCH_BEGIN) && l.includes(PATCH_END));
  // Only the legacy shell call makes a patch program mixed: a unified-exec
  // command beside the patch keeps the File Change card it always had, and
  // restores as its own card from its native CommandExecution when recorded.
  const shellCalls = calls.filter((c) => c.name === 'shell_command');
  const applyCalls = calls.filter((c) => c.name === 'apply_patch');

  // File edit: the envelope is the substance, however it reached apply_patch
  // (direct literal or via a const). Multiple envelopes concatenate — the
  // client-side envelope parser is section-driven and skips framing lines.
  if (envelopes.length > 0 && applyCalls.length > 0 && shellCalls.length === 0) {
    return { name: 'apply_patch', input: { input: envelopes.join('\n') } };
  }
  if (envelopes.length > 0 || calls.length !== 1) return null;

  // Exactly one call whose argument is a static object literal.
  const call = calls[0];
  const argText = readCallArguments(program, call.parenIndex);
  if (!argText) return null;
  const key = SHELL_TOOLS.get(call.name);
  if (key) {
    const command = staticCallProp(argText, key);
    if (!command) return null;
    const parsed = callArgumentValue(argText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const input: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
      delete input[key];
      return { name: 'shell_command', input: { ...input, command } };
    }
    const input: Record<string, unknown> = { command };
    const workdir = staticCallProp(argText, 'workdir');
    if (workdir) input.workdir = workdir;
    return { name: 'shell_command', input };
  }
  const mcp = splitMcpToolName(call.name);
  if (mcp) return { name: 'mcp_tool_call', input: { ...mcp, arguments: callArgumentValue(argText) } };
  if (call.name === 'view_image') {
    const viewed = staticCallProp(argText, 'path');
    return viewed ? { name: 'image_view', input: { path: viewed } } : null;
  }
  return null;
}

/** Native completed-item kinds a code-mode program's own call records (cli 0.164.0) —
 *  see nativeKindOf for the web search's. */
export type HarnessNativeKind = 'CommandExecution' | 'McpToolCall' | 'ImageView' | 'WebSearch';

/**
 * The native item a single-call program's work is recorded as, if any. The
 * live stream never shows the program as a card — only that item — so when
 * the item lands while the program is open it becomes the card and the
 * program's own card goes (one action, one card). A program that defeats the
 * static scan (a variable path, a loop) still counts: the item carries what it
 * did. [observed] 0.164.0: the item's id is its own (`exec-…`), never the
 * program's call id, and some programs record no item at all.
 */
function harnessNativeKind(program: string): HarnessNativeKind | null {
  if (!program.includes('tools.')) return null;
  const { calls } = scanHarnessProgram(program);
  if (calls.length !== 1) return null;
  const { name } = calls[0];
  if (SHELL_TOOLS.has(name)) return 'CommandExecution';
  if (splitMcpToolName(name)) return 'McpToolCall';
  if (name === 'web__run') return 'WebSearch';
  return name === 'view_image' ? 'ImageView' : null;
}

/** Collaboration tool function names → the live item's `tool` (schema 0.164.0 CollabAgentTool). */
const COLLAB_TOOLS: ReadonlyMap<string, string> = new Map([
  ['spawn_agent', 'spawnAgent'],
  ['send_input', 'sendInput'],
  ['resume_agent', 'resumeAgent'],
  ['wait_agent', 'wait'],
  ['close_agent', 'closeAgent'],
  ['send_message', 'sendMessage'],
  ['followup_task', 'followupTask'],
  ['interrupt_agent', 'interruptAgent'],
  ['list_agents', 'listAgents'],
]);

const snakeToCamel = (key: string): string => key.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());

/**
 * A direct function call under the vocabulary the live stream names the same
 * action by ([observed] 0.164.0 — code mode off, or tools the model calls
 * directly): `exec_command({cmd})` is a shell run, a call whose `namespace` is
 * `mcp__<server>` is that server's MCP tool, `view_image` is an image view and
 * a `collaboration` call is a sub-agent tool call. The collaboration message
 * is encrypted (`gAAAA…`) and never rides the card.
 */
function restoreCallVocabulary(
  name: string,
  namespace: unknown,
  input: Record<string, unknown>
): { name: string; input: Record<string, unknown> } {
  if (typeof namespace === 'string' && namespace.startsWith('mcp__')) {
    return { name: 'mcp_tool_call', input: { server: namespace.slice('mcp__'.length).replace(/__$/, ''), tool: name, arguments: input } };
  }
  if (namespace === 'collaboration') {
    const receiver = typeof input.target === 'string' ? input.target : typeof input.task_name === 'string' ? input.task_name : '';
    return {
      name: 'collab_agent_tool_call',
      input: {
        tool: COLLAB_TOOLS.get(name) ?? snakeToCamel(name),
        ...(receiver ? { receiverAgents: [receiver] } : {}),
        ...(typeof input.model === 'string' ? { model: input.model } : {}),
        ...(typeof input.reasoning_effort === 'string' ? { reasoningEffort: input.reasoning_effort } : {}),
      },
    };
  }
  if (namespace === undefined || namespace === null || namespace === '') {
    const key = SHELL_TOOLS.get(name);
    if (key && typeof input[key] === 'string') {
      return {
        name: 'shell_command',
        input: { command: input[key], ...(typeof input.workdir === 'string' ? { workdir: input.workdir } : {}) },
      };
    }
    if (name === 'view_image' && typeof input.path === 'string') return { name: 'image_view', input: { path: input.path } };
  }
  return { name, input };
}

/**
 * A tool output can be a CONTENT-BLOCK ARRAY rather than a string — the
 * `imagegen` tool answers with `[{type:'input_image', image_url:'data:…'},
 * {type:'input_text', text:'Generated images are saved to …'}]` ([observed]).
 * Stringifying that put ~2.7MB of base64 into the restored transcript, where it
 * rendered as a wall of gibberish instead of the picture the user made.
 *
 * Split it: text blocks become the readable output, image blocks are
 * materialized into the session image directory and returned as URL refs.
 * Without an image context (no project resolved) the images are dropped rather
 * than inlined — a URL scheme is the only way the client can show them.
 */
function parseToolOutputBlocks(
  blocks: unknown[],
  imageContext: CodexImageContext | undefined,
  sessionId: string,
  generatedImageUrls: Set<string>
): { output: string; images: ImageRef[] } {
  const texts: string[] = [];
  const images: ImageRef[] = [];
  for (const raw of blocks) {
    const b = raw as RolloutContentBlock | undefined;
    if (b?.type === 'input_image' && typeof b.image_url === 'string') {
      if (!imageContext) continue;
      const ref = buildCodexImageRef(b.image_url, undefined, imageContext, sessionId, images.length + 1);
      // A harness cell hands a generated picture BACK to the model when it is
      // collected, so the same bytes reach the transcript twice: once as the
      // generation event, once inside the collecting call's output. Show it
      // where it was produced, not again where it was fetched. Only GENERATED
      // pictures are filtered — two calls that return the same bytes (the same
      // file viewed twice) are two cards, each with its picture, as live.
      if (ref && !generatedImageUrls.has(ref.url)) images.push(ref);
      continue;
    }
    if (typeof b?.text === 'string') texts.push(b.text);
  }
  return { output: texts.join('\n'), images };
}

// ---------------------------------------------------------------------------
// Generated images (ISSUE-136)
// ---------------------------------------------------------------------------
//
// An imagegen turn puts its picture where no response_item can carry it. The
// harness call's own output record holds just the TRUNCATED stdout ([observed]
// `Warning: truncated output (original token count: 641365)` followed by a
// clipped `{"image_url":"data:image/png;base64,…` fragment), so those bytes are
// unusable. The full PNG lives on the `event_msg:item_completed` record —
// `item {type:'Extension', kind:'image_gen.generation', result:<raw base64>,
// revisedPrompt, savedPath}`, the persisted twin of the live `imageGeneration`
// item. Reading response_item lines only is what made a restored imagegen card
// come back without its picture.
//
// The event becomes its OWN tool card, exactly as the live stream renders it
// (same card id — the item id — same `image_generation` name, same
// prompt/saved-path body). It is not folded into the enclosing `exec` card,
// because the harness generates images in BACKGROUND CELLS: a program yields
// after ~1s and its pictures land minutes later, interleaved with unrelated
// calls ([observed] — a generation event recorded between an apply_patch call
// and that call's output). Only the event itself knows which picture it is.
//
// One picture, one card: when a cell's result is later collected, the harness
// hands the SAME bytes back inside the collecting call's output blocks, so the
// picture would otherwise appear twice in a restored transcript (and did, for
// every image of a 155-image session [observed]). The accumulator remembers
// what it has already generated and keeps the first — the generation itself,
// which is also where the live stream showed it. The rule covers generated
// pictures only: any other call returning bytes it did not generate (an image
// view, an MCP screenshot) keeps them, even when an earlier call returned the
// same file — the live stream drew both cards with their picture.
//
// (`view_image` needs nothing here: its output response_item embeds the real
// `input_image` data URL, which parseToolOutputBlocks already restores.)

const IMAGE_GEN_ITEM_TYPE = 'Extension';
/** The card name of a generated picture — the live adapter's name too. */
const GENERATED_IMAGE_TOOL_NAME = 'image_generation';
const IMAGE_GEN_ITEM_KIND = 'image_gen.generation';

interface RolloutGeneratedImage {
  id?: unknown;
  result?: unknown;
  revisedPrompt?: unknown;
  savedPath?: unknown;
}

/** The completed image-generation item of an `item_completed` event, or null
 *  for every other event (including a generation that produced no bytes —
 *  there is nothing to show, and its failure text rides the harness card).
 *  An empty `result` with a `savedPath` is a picture whose inline copy the
 *  Codex image cleanup removed (ISSUE-196) — the PNG on disk is the picture. */
function generatedImageItemOf(payload: Record<string, unknown>): RolloutGeneratedImage | null {
  if (payload.type !== 'item_completed') return null;
  const item = payload.item as (RolloutGeneratedImage & { type?: unknown; kind?: unknown }) | undefined;
  if (!item || item.type !== IMAGE_GEN_ITEM_TYPE || item.kind !== IMAGE_GEN_ITEM_KIND) return null;
  if (typeof item.result === 'string' && item.result.length > 0) return item;
  return item.result === '' && typeof item.savedPath === 'string' && item.savedPath ? item : null;
}

/**
 * Append the tool card for one generated picture. Body mirrors the live
 * adapter: the model's rewritten prompt plus the path the CLI saved the
 * original to, with the bytes materialized into the session image directory
 * under the content-hash filename both routes share — so the copy the live
 * turn already wrote is reused, not duplicated.
 */
function pushGeneratedImageCard(
  payload: Record<string, unknown>,
  acc: CodexParseAccumulator,
  sessionId: string,
  timestamp: string,
  fallbackId: string,
  imageContext: CodexImageContext
): void {
  const item = generatedImageItemOf(payload);
  if (!item) return;
  const ref =
    typeof item.result === 'string' && item.result.length > 0
      ? codexImageRefFromBase64(item.result, 'image/png', 'generated-image.png', imageContext, sessionId)
      : codexImageRefFromFile(item.savedPath as string, 'generated-image.png', imageContext, sessionId);
  if (!ref || acc.generatedImageUrls.has(ref.url)) return;
  acc.generatedImageUrls.add(ref.url);
  const lines: string[] = [];
  if (typeof item.revisedPrompt === 'string' && item.revisedPrompt) lines.push(item.revisedPrompt);
  if (typeof item.savedPath === 'string' && item.savedPath) lines.push(`Saved to ${item.savedPath}`);
  acc.messages.push({
    id: typeof item.id === 'string' && item.id ? item.id : fallbackId,
    type: 'tool_use',
    content: '',
    timestamp,
    toolName: GENERATED_IMAGE_TOOL_NAME,
    toolInput: {},
    toolResult: { success: true, output: lines.join('\n\n'), images: [ref] },
  });
}

// ---------------------------------------------------------------------------
// Chunk-based parse machinery (incremental cache support)
// ---------------------------------------------------------------------------
//
// The rollout is append-only, so the parse is expressible as: carry a small
// state forward, feed each newly-appended byte range through the same
// two-pass-over-the-chunk transform. codexRolloutCache persists this state
// (plus the accumulated messages) between server calls so a session open costs
// the NEW bytes, not the whole transcript. The full-file parseCodexRollout
// below is the same machinery run over the entire file in one sweep.

/**
 * Carried across chunks (and serialized by codexRolloutCache):
 * - `lineIndex`: parsed-line counter — fallback message-id base when a line
 *   carries no `ordinal` (pre-ordinal rollouts).
 * - real-user-prompt set: pass 1's output. A confirming event may arrive in a
 *   later chunk, so wrapper-shaped candidates retain their original position.
 */
export interface CodexParseState {
  lineIndex: number;
  hasUserMessageEvents: boolean;
  realUserPrompts: Set<string>;
  /** `promptText` is the rollout text as the events recorded it, kept only when
   *  it differs from the displayed content (a stripped text-attachment note). */
  pendingUserMessages: Array<{ message: HistoryMessage; precedingMessageId?: string; promptText?: string }>;
  /** The single-call code-mode program awaiting its output, while its native
   *  item may still land and replace its card (see harnessNativeKind).
   *  `nativeIds` are the cards that did. */
  openHarness?: { callId: string; kind: HarnessNativeKind; nativeIds: string[] };
  /** Single-command programs whose output yielded a still-running process, or
   *  said Stop cut the command off — the command's native item lands later and
   *  replaces their card. */
  yieldedShells?: Array<{ callId: string; command: string }>;
  /** Answers the engine withheld (moderation hide / block): their notice card is
   *  placed at the `item_completed` event, which precedes the answer's own
   *  `response_item` ([observed] 0.177.4, same `msg_…` id); that answer is dropped. */
  withheldAnswerIds?: string[];
}

export function createCodexParseState(): CodexParseState {
  return { lineIndex: 0, hasUserMessageEvents: false, realUserPrompts: new Set(), pendingUserMessages: [] };
}

/** Accumulator the chunks append into. `toolUseByCallId` holds live references
 *  into `messages`, so an output arriving in a LATER chunk merges onto the
 *  already-accumulated tool_use exactly like the single-pass parse did. */
export interface CodexParseAccumulator {
  messages: HistoryMessage[];
  toolUseByCallId: Map<string, HistoryMessage>;
  /** URLs of the generated pictures already placed in this transcript — one
   *  generated image, one card (see the generated-images section).
   *  Reconstructible from `messages` (the image-generation cards), so a
   *  cache-resumed parse carries the same rule as a cold one. */
  generatedImageUrls: Set<string>;
}

export function createCodexParseAccumulator(messages: HistoryMessage[] = []): CodexParseAccumulator {
  const toolUseByCallId = new Map<string, HistoryMessage>();
  const generatedImageUrls = new Set<string>();
  for (const m of messages) {
    if (m.type !== 'tool_use') continue;
    toolUseByCallId.set(m.id, m);
    if (m.toolName !== GENERATED_IMAGE_TOOL_NAME) continue;
    for (const img of m.toolResult?.images ?? []) generatedImageUrls.add(img.url);
  }
  return { messages, toolUseByCallId, generatedImageUrls };
}

/**
 * Codex's stop row — `<turn_aborted>…</turn_aborted>`, recorded when a turn is
 * interrupted (Stop, or a denied approval, which cancels the turn). A stop, not
 * someone's message: [observed] 0.164.0 with a ChatGPT login records it as a
 * developer message (skipped), 0.159.3 and a custom provider as a USER message.
 * Shared with the runner's Codex judge, which reads the same row as a stop.
 */
export function isCodexTurnAbortedMarker(text: string): boolean {
  return /^\s*<turn_aborted>[\s\S]*<\/turn_aborted>\s*$/.test(text);
}

/** Legacy fallback: match injected wrappers (and the stop row), never arbitrary
 *  HTML/XML prompts. A prompt event confirming the same text still keeps it.
 *  The AGENTS.md block names its folder ("for <path>") only for a project file; the
 *  global `CODEX_HOME/AGENTS.md` alone — and the "no longer apply" block a resume
 *  injects once that file is gone — come as a bare `# AGENTS.md instructions`
 *  ([observed] 0.164.0 and 0.177.4). */
function isInjectedUserContext(text: string): boolean {
  const trimmed = text.trim();
  return isCodexTurnAbortedMarker(trimmed)
    || /^<(environment_context|permissions instructions|skills_instructions|user_instructions|recommended_plugins)>[\s\S]*<\/\1>$/.test(trimmed)
    || /^# AGENTS\.md instructions(?: for [^\n]+)?\r?\n[\s\S]*<INSTRUCTIONS>/.test(trimmed);
}

/** Pass 1 over a chunk: harvest real prompts from either persisted event dialect.
 *  The substring gate skips JSON.parse for the overwhelming majority of lines
 *  (a multi-MB tool-output line never needs decoding just to look for events —
 *  false positives merely cost one parse, false negatives are impossible). */
function collectUserPromptEvents(rawLines: string[], state: CodexParseState): void {
  for (const raw of rawLines) {
    if (!raw.includes('"user_message"') && !raw.includes('"UserMessage"')) continue;
    let line: RolloutLine;
    try {
      line = JSON.parse(raw) as RolloutLine;
    } catch {
      continue;
    }
    if (line.type === 'event_msg' && line.payload?.type === 'user_message') {
      state.hasUserMessageEvents = true;
      const message = line.payload.message;
      if (typeof message === 'string') state.realUserPrompts.add(message);
    } else if (line.type === 'event_msg' && line.payload?.type === 'item_completed') {
      // New rollouts persist the real prompt as a completed UserMessage item.
      const item = line.payload.item as { type?: string; content?: Array<{ type?: string; text?: string }> } | undefined;
      if (item?.type !== 'UserMessage' || !Array.isArray(item.content)) continue;
      const text = item.content.filter((b) => typeof b.text === 'string').map((b) => b.text).join('\n');
      state.hasUserMessageEvents = true;
      state.realUserPrompts.add(text);
    }
  }
}

/** Resolve late confirmations before processing the new chunk, preserving file order. */
function restorePendingUserMessages(state: CodexParseState, acc: CodexParseAccumulator): void {
  for (let i = state.pendingUserMessages.length - 1; i >= 0; i--) {
    const pending = state.pendingUserMessages[i];
    if (!state.realUserPrompts.has(pending.promptText ?? pending.message.content)) continue;
    const position = pending.precedingMessageId
      ? acc.messages.findIndex((message) => message.id === pending.precedingMessageId) + 1 : 0;
    acc.messages.splice(position, 0, pending.message);
    state.pendingUserMessages.splice(i, 1);
  }
}

/**
 * A native execution's command as one line. Live v2 items carry the shell-joined
 * string; the rollout persists the argv array instead (`[shell, '-Command',
 * script]` — [observed] cli 0.159.3), which a string-only read dropped, leaving
 * every restored Command card without the command it ran. Join the argv with
 * POSIX quoting, the same family as the live string.
 */
function commandLineOf(command: unknown): string | null {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command) || !command.every((arg) => typeof arg === 'string')) return null;
  return command
    .map((arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'"'"'`)}'`))
    .join(' ');
}

/**
 * Native completed items restored as tool cards, under the live stream's names
 * for the same items (`codexToolName` — the v2 type in snake_case). The
 * rollout persists them PascalCase with snake_case fields ([observed] 0.164.0).
 */
const NATIVE_TOOL_NAMES: ReadonlyMap<string, string> = new Map([
  ['CommandExecution', 'command_execution'],
  ['McpToolCall', 'mcp_tool_call'],
  ['ImageView', 'image_view'],
  ['WebSearch', 'web_search'],
  ['CollabAgentToolCall', 'collab_agent_tool_call'],
  ['SubAgentActivity', 'sub_agent_activity'],
]);

/**
 * A completed item's kind. Most are their `type`; a web search is persisted as
 * an `Extension` of kind `web.search` (`{query, action, results}` — [observed]
 * 0.164.0, the twin of the live `webSearch` item; no `web_search_call` record
 * exists), so it gets the live item's name. Other `Extension` kinds (a
 * generated picture) are read by their own path.
 */
function nativeKindOf(item: Record<string, unknown>): string {
  const type = typeof item.type === 'string' ? item.type : '';
  if (type === 'Extension') return item.kind === 'web.search' ? 'WebSearch' : '';
  return type;
}

/** An encrypted inter-agent message ([observed] Fernet tokens) — never card content. */
const ENCRYPTED_TOKEN_RE = /^gAAAAA[\w-]+=*$/;

/** A persisted item's request side as the live card input: its own fields, camelCased. */
function nativeItemInput(item: Record<string, unknown>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    if (key === 'type' || key === 'id' || key === 'status' || key === 'duration' || value === null || value === undefined) continue;
    if (typeof value === 'string' && ENCRYPTED_TOKEN_RE.test(value)) continue;
    input[snakeToCamel(key)] = value;
  }
  return input;
}

/** `{secs, nanos}` (persisted) or `durationMs` (live) as milliseconds. */
function nativeDurationMs(item: Record<string, unknown>): number | undefined {
  if (typeof item.durationMs === 'number') return item.durationMs;
  const duration = item.duration as { secs?: number; nanos?: number } | undefined;
  return duration && typeof duration.secs === 'number' ? duration.secs * 1000 + (duration.nanos ?? 0) / 1_000_000 : undefined;
}

/** A persisted MCP outcome — `result.content` blocks and `error` — as the live card reads it. */
function nativeMcpOutcome(
  item: Record<string, unknown>,
  imageContext: CodexImageContext | undefined,
  sessionId: string,
  generatedImageUrls: Set<string>
): { output: string; images: ImageRef[]; failed: boolean } {
  const texts: string[] = [];
  const images: ImageRef[] = [];
  const content = (item.result as { content?: unknown } | null | undefined)?.content;
  for (const raw of Array.isArray(content) ? content : []) {
    const b = raw as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown } | null;
    if (b?.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    else if (b?.type === 'image' && typeof b.data === 'string') {
      if (!imageContext) continue;
      const mimeType = typeof b.mimeType === 'string' ? b.mimeType : 'image/png';
      const ref = codexImageRefFromBase64(b.data, mimeType, `image-${images.length + 1}`, imageContext, sessionId);
      if (ref && !generatedImageUrls.has(ref.url)) images.push(ref);
    }
  }
  const error = item.error as { message?: unknown } | string | null | undefined;
  const errorText = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : error ? JSON.stringify(error) : '';
  if (errorText) texts.push(errorText);
  return { output: capToolOutput(texts.join('\n')), images, failed: item.status === 'failed' || !!errorText };
}

/** A persisted path is a `file://` URL ([observed] 0.164.0); the live item's is a plain path. */
function plainPathOf(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  if (!value.startsWith('file://')) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return value;
  }
}

/** Whether a unified-exec result says the process is still running (output yielded). */
const YIELDED_EXEC_RE = /Process running with session ID|"session_id":\s*\d/;

/**
 * A native item has its own outcome, independent of the enclosing JS harness.
 * A call recorded under the same id (a direct call) takes the item's
 * vocabulary and outcome; otherwise the item is a card of its own — and when
 * it is the work of the open single-call program, the program's card goes.
 */
function restoreNativeItem(
  payload: Record<string, unknown>,
  state: CodexParseState,
  acc: CodexParseAccumulator,
  timestamp: string,
  fallbackId: string,
  sessionId: string,
  imageContext: CodexImageContext | undefined
): void {
  if (payload.type !== 'item_completed') return;
  const item = payload.item as Record<string, unknown> | undefined;
  const itemType = item ? nativeKindOf(item) : '';
  const toolName = NATIVE_TOOL_NAMES.get(itemType);
  if (!item || !toolName) return;
  const id = typeof item.id === 'string' && item.id ? item.id : fallbackId;
  let target = acc.toolUseByCallId.get(id);
  const created = !target;
  // A direct call whose own result said the process was still running — the
  // item, landing at the turn's end, overwrites that result below (RU-08 v2 #42).
  const yieldedCall = target !== undefined && isYieldedResult(target.toolResult);

  if (itemType === 'CommandExecution') {
    if (!target) {
      const command = commandLineOf(item.command);
      target = {
        id, type: 'tool_use', content: '', timestamp, toolName,
        toolInput: {
          ...(command ? { command } : {}),
          ...(typeof item.cwd === 'string' ? { cwd: item.cwd } : {}),
        },
      };
    }
    const exitCode = item.exit_code ?? item.exitCode;
    const success = exitCode === 0 && item.status !== 'failed';
    const rawOutput = typeof item.aggregated_output === 'string'
      ? item.aggregated_output
      : typeof item.aggregatedOutput === 'string'
        ? item.aggregatedOutput
        : [item.stdout, item.stderr].filter((v): v is string => typeof v === 'string').join('\n');
    const output = capToolOutput(rawOutput);
    target.toolResult = success ? { success, output } : { success, error: output };
    // A silent failure gets its reason below, once the program it ended is known.
  } else {
    let toolInput: Record<string, unknown>;
    if (itemType === 'McpToolCall') {
      let args = item.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          /* not JSON — shown as recorded */
        }
      }
      toolInput = { server: item.server, tool: item.tool, ...(args !== undefined ? { arguments: args } : {}) };
    } else if (itemType === 'ImageView') {
      const viewed = plainPathOf(item.path);
      toolInput = viewed ? { path: viewed } : {};
    } else if (itemType === 'WebSearch') {
      // The live card's request side; `results` is the outcome (the live card has no body).
      toolInput = {
        ...(item.query !== undefined && item.query !== null ? { query: item.query } : {}),
        ...(item.action !== undefined && item.action !== null ? { action: item.action } : {}),
      };
    } else {
      toolInput = nativeItemInput(item);
    }
    target ??= { id, type: 'tool_use', content: '', timestamp, toolName, toolInput };
    target.toolName = toolName;
    target.toolInput = toolInput;
    if (itemType === 'McpToolCall') {
      const { output, images, failed } = nativeMcpOutcome(item, imageContext, sessionId, acc.generatedImageUrls);
      target.toolResult = {
        ...(failed ? { success: false, error: output } : { success: true, output }),
        ...(images.length > 0 ? { images } : {}),
      };
    } else if (item.status === 'failed' || item.status === 'interrupted') {
      const prior = target.toolResult;
      target.toolResult = { success: false, error: prior?.error || prior?.output || '' };
    } else {
      target.toolResult ??= { success: true, output: '' };
    }
  }
  const durationMs = nativeDurationMs(item);
  if (durationMs !== undefined) target.toolDuration = durationMs;
  if (!created) {
    giveFailureReason(target, item, undefined, yieldedCall);
    return;
  }
  // A command Stop cut off records its item AFTER the turn's `turn_aborted`
  // ([observed] 0.164.0), so the stop card already closes the list — the late
  // card belongs to the turn the card ends and goes before it (RU-03.1 v2
  // verify24 신규-A). The card is checked in `messages`, which carries across
  // chunks and the rollout cache, so a late item in a later chunk lands the same.
  const last = acc.messages[acc.messages.length - 1];
  if (last?.subtype === 'abort' && last.abortFromTranscript) acc.messages.splice(acc.messages.length - 1, 0, target);
  else acc.messages.push(target);
  acc.toolUseByCallId.set(id, target);

  // The live stream shows a code-mode program only as the items it ran.
  let programCallId: string | undefined;
  const open = state.openHarness;
  // A program whose command outlived it (output yielded "still running")
  // finishes later, under another program — matched by the command it ran,
  // even while that other program is open, unless it is the open one's own.
  const script = itemType === 'CommandExecution'
    ? (Array.isArray(item.command) ? item.command[item.command.length - 1] : item.command)
    : undefined;
  const yieldedAt = script !== undefined ? (state.yieldedShells?.findIndex((s) => s.command === script) ?? -1) : -1;
  const openCommand = open ? acc.toolUseByCallId.get(open.callId)?.toolInput?.command : undefined;
  if (open && open.kind === itemType && open.callId !== id && (yieldedAt === -1 || openCommand === script)) {
    open.nativeIds.push(id);
    programCallId = open.callId;
  } else if (yieldedAt !== -1) {
    programCallId = state.yieldedShells!.splice(yieldedAt, 1)[0].callId;
  }
  const program = programCallId !== undefined ? acc.toolUseByCallId.get(programCallId) : undefined;
  if (program) {
    acc.messages.splice(acc.messages.indexOf(program), 1);
    acc.toolUseByCallId.delete(programCallId!);
  }
  // The program Stop cut off recorded who ended the command and when
  // (`aborted by user after 5.5s`) — the most specific reason there is. A
  // program that came back "still running" left the command to the turn's end.
  giveFailureReason(
    target,
    item,
    program?.toolResult?.success === false ? program.toolResult.error : undefined,
    isYieldedResult(program?.toolResult),
  );
}

/** Whether a call came back with its process still running (unified exec
 *  yielded after `yield_time_ms`) — a success whose text says so. */
function isYieldedResult(result: HistoryMessage['toolResult']): boolean {
  return result?.success === true && typeof result.output === 'string' && YIELDED_EXEC_RE.test(result.output);
}

/**
 * A failure that recorded no text of its own reads its reason, as the live
 * card does — never an empty error the card can only call "unknown"
 * (RU-08 v2 #38, the restore side of #33). `yielded`: the command outlived its
 * wait and was stopped at the turn's end, not cut off (#42).
 */
function giveFailureReason(target: HistoryMessage, item: Record<string, unknown>, programError?: string, yielded = false): void {
  const result = target.toolResult;
  if (!result || result.success !== false || result.error) return;
  target.toolResult = { ...result, error: programError || codexToolFailureReason(item, { yielded }) };
}

/** Pass 2 over a chunk: transform response_item lines into HistoryMessages. */
function transformRolloutLines(
  rawLines: string[],
  state: CodexParseState,
  acc: CodexParseAccumulator,
  sessionId: string,
  imageContext?: CodexImageContext
): void {
  const { messages, toolUseByCallId } = acc;

  for (const raw of rawLines) {
    if (!raw.trim()) continue;
    let line: RolloutLine;
    try {
      line = JSON.parse(raw) as RolloutLine;
    } catch {
      // Skip malformed lines (append-only store — partial tail writes possible)
      continue;
    }
    // Message ids: `ordinal` (present in modern rollouts, position-independent —
    // a tail-window parse yields the same ids as a full parse) with the parsed-
    // line counter as the legacy fallback. Keep the counter monotonic past any
    // ordinal so mixed files cannot collide.
    const ordinal = typeof line.ordinal === 'number' ? line.ordinal : undefined;
    const lineIndex = ordinal !== undefined ? ordinal + 1 : state.lineIndex + 1;
    state.lineIndex = Math.max(state.lineIndex + 1, lineIndex);
    if (line.type === 'event_msg' && line.payload) {
      if (line.payload.type === 'user_message'
        || (line.payload.type === 'item_completed' && (line.payload.item as { type?: string } | undefined)?.type === 'UserMessage')) {
        // An authoritative prompt closes the turn's unmatched injected wrappers.
        state.pendingUserMessages = [];
      }
      // RU-03.1 v2 #31: a person's stop (Stop, or a denied approval, which
      // cancels the turn) is recorded as this event — the stop row beside it stays
      // filtered, so the event alone yields the stop card. Another reason
      // (`replaced` — a turn superseded by the next) is not a person's stop.
      if (line.payload.type === 'turn_aborted' && line.payload.reason === 'interrupted') {
        messages.push(transcriptAbortCard(`${sessionId}-ri-${lineIndex}`, line.timestamp ?? new Date(0).toISOString()));
      }
      const completed = line.payload.type === 'item_completed'
        ? line.payload.item as { type?: unknown; id?: unknown; moderation?: unknown } | undefined
        : undefined;
      const withheld = completed?.type === 'AgentMessage' && typeof completed.id === 'string'
        ? answerWithheldNotice(completed.moderation)
        : null;
      if (withheld) {
        messages.push({
          id: `${sessionId}-ri-${lineIndex}`,
          type: 'system',
          subtype: 'engine-notice',
          content: '',
          timestamp: line.timestamp ?? new Date(0).toISOString(),
          notice: withheld,
        });
        (state.withheldAnswerIds ??= []).push(completed!.id as string);
      }
      restoreNativeItem(
        line.payload,
        state,
        acc,
        line.timestamp ?? new Date(0).toISOString(),
        `${sessionId}-ri-${lineIndex}`,
        sessionId,
        imageContext
      );
      // Native execution outcomes and generated pictures survive in events.
      if (imageContext) {
        pushGeneratedImageCard(
          line.payload,
          acc,
          sessionId,
          line.timestamp ?? new Date(0).toISOString(),
          `${sessionId}-ri-${lineIndex}`,
          imageContext
        );
      }
      continue;
    }
    if (line.type === 'compacted') {
      // A compaction — Codex's own or the context gauge's — renders as the same
      // divider a Claude transcript's compact boundary does. A LOCAL compaction
      // (custom provider / API key) records the summary turn's answer as an
      // assistant message right before this line, and the summary it keeps is
      // that answer behind a fixed prefix (`message`) — the divider already
      // says what happened, as a Claude summary does, so the answer goes. A
      // remote compaction records no answer (`message` is empty); an answer
      // the summary does not end with is an ordinary turn's and stays.
      const summary = typeof line.payload?.message === 'string' ? line.payload.message.trimEnd() : '';
      const last = messages[messages.length - 1];
      if (summary && last?.type === 'assistant' && last.content.trim() && summary.endsWith(last.content.trim())) {
        messages.pop();
      }
      messages.push({
        id: `${sessionId}-ri-${lineIndex}`,
        type: 'system',
        subtype: 'compact_boundary',
        content: 'Conversation compacted',
        timestamp: line.timestamp ?? new Date(0).toISOString(),
      });
      continue;
    }
    if (line.type !== 'response_item' || !line.payload) continue;
    const p = line.payload;
    const timestamp = line.timestamp ?? new Date(0).toISOString();

    switch (p.type) {
      case 'message': {
        const role = p.role;
        if (role === 'assistant') {
          const withheldAt = typeof p.id === 'string' ? state.withheldAnswerIds?.indexOf(p.id) ?? -1 : -1;
          if (withheldAt >= 0) {
            state.withheldAnswerIds!.splice(withheldAt, 1);
            break; // its notice card already stands in its place
          }
          const text = textOf(p);
          if (!text) break;
          messages.push({
            id: `${sessionId}-ri-${lineIndex}`,
            type: 'assistant',
            content: text,
            timestamp,
          });
        } else if (role === 'user') {
          // BS-14: strip attachment wrapper markers before matching — the
          // event_msg prompt is the PURE text (attachments ride separate fields).
          const { text, images } = parseUserContent(p);
          // An image-only send has no text item (RU-03.3 v2 #27) — the images hold it up.
          if (!text && images.length === 0) break;
          // Injected context wrappers (AGENTS.md / permission instructions) are
          // user-role items too. Ordinary author text must not depend on a
          // confirming event landing in the same read chunk.
          const isReal = state.realUserPrompts.has(text) || !isInjectedUserContext(text);
          // BS-16 UX-001: the engine copy of a prompt carries the saved-path
          // note for text attachments, and the rollout records that copy. Peel
          // it back into chips the way the Claude replay does — AFTER the
          // event match above, because the events recorded the note too. An
          // attachment-only message survives with empty text: the chips carry it.
          const { text: noteless, paths: savedTextPaths } = parseTextAttachmentNote(text);
          // A snippet send's screen-language line is engine-only too (RU-10.2.2 v2 verify16 #31).
          const userText = stripHumanLanguageNote(noteless);
          const imageRefs = [
            ...(imageContext
              ? images
                  .map((img, i) =>
                    'unreadPath' in img
                      ? codexUnreadImageRef(img.unreadPath, img.name, imageContext, sessionId)
                      : buildCodexImageRef(img.dataUrl, img.name, imageContext, sessionId, i + 1)
                  )
                  .filter((r): r is ImageRef => r !== null)
              : []),
            ...textAttachmentChips(savedTextPaths),
          ];
          const userMessage: HistoryMessage = {
            id: `${sessionId}-ri-${lineIndex}`,
            type: 'user',
            content: userText,
            timestamp,
            ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
          };
          if (isReal) messages.push(userMessage);
          else state.pendingUserMessages.push({
            message: userMessage,
            ...(messages.length > 0 ? { precedingMessageId: messages[messages.length - 1].id } : {}),
            ...(userText !== text ? { promptText: text } : {}),
          });
        }
        // role 'developer' (and anything else): system-injected — skipped
        break;
      }
      case 'function_call': {
        const callId = typeof p.call_id === 'string' ? p.call_id : `${sessionId}-call-${lineIndex}`;
        const name = typeof p.name === 'string' ? p.name : 'tool';
        let input: Record<string, unknown>;
        try {
          input =
            typeof p.arguments === 'string'
              ? (JSON.parse(p.arguments) as Record<string, unknown>)
              : ((p.arguments as Record<string, unknown>) ?? {});
        } catch {
          input = { raw: p.arguments };
        }
        const restored = restoreCallVocabulary(name, p.namespace, input);
        const toolMessage: HistoryMessage = {
          id: callId, // call_id doubles as the live tool-card id — stable across reloads
          type: 'tool_use',
          content: '',
          timestamp,
          toolName: restored.name,
          toolInput: restored.input,
        };
        toolUseByCallId.set(callId, toolMessage);
        messages.push(toolMessage);
        break;
      }
      case 'custom_tool_call': {
        // File edits ride a DIFFERENT record shape than shell calls
        // (Story 41.4 [observed]): {type:'custom_tool_call', name:'apply_patch',
        // call_id, input:'*** Begin Patch…'} — `input` is the raw patch STRING,
        // not JSON arguments. Without this case the restored transcript silently
        // drops every file-change tool card.
        // cli ≥0.144.5: the record is named `exec` and `input` is a JS harness
        // program — single-purpose programs unwrap back to that vocabulary.
        const callId = typeof p.call_id === 'string' ? p.call_id : `${sessionId}-call-${lineIndex}`;
        const name = typeof p.name === 'string' ? p.name : 'tool';
        const rawInput = typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? '');
        const unwrapped = name === 'exec' ? unwrapExecHarnessCall(rawInput) : null;
        const nativeKind = name === 'exec' ? harnessNativeKind(rawInput) : null;
        state.openHarness = nativeKind ? { callId, kind: nativeKind, nativeIds: [] } : undefined;
        const toolMessage: HistoryMessage = {
          id: callId,
          type: 'tool_use',
          content: '',
          timestamp,
          toolName: unwrapped ? unwrapped.name : name,
          toolInput: unwrapped ? unwrapped.input : { input: rawInput },
        };
        toolUseByCallId.set(callId, toolMessage);
        messages.push(toolMessage);
        break;
      }
      case 'custom_tool_call_output':
      case 'function_call_output': {
        const callId = typeof p.call_id === 'string' ? p.call_id : '';
        const open = state.openHarness?.callId === callId ? state.openHarness : undefined;
        if (open) state.openHarness = undefined;
        if (open && open.nativeIds.length > 0) {
          // The program's card gave way to the items it ran, which carry their
          // own outcome. Only its pictures are news: an image view's item holds
          // a path, the program's output the bytes — one per view, in order.
          // A picture one of those items already carries (an MCP result's
          // image, echoed in the program's output) is not news.
          if (Array.isArray(p.output)) {
            const cards = open.nativeIds.map((id) => toolUseByCallId.get(id)).filter((m): m is HistoryMessage => !!m);
            const carried = new Set(cards.flatMap((m) => (m.toolResult?.images ?? []).map((img) => img.url)));
            const images = parseToolOutputBlocks(p.output as unknown[], imageContext, sessionId, acc.generatedImageUrls)
              .images.filter((image) => !carried.has(image.url));
            const viewers = cards.filter((m) => m.toolName === 'image_view');
            const holders = viewers.length > 0 ? viewers : cards.slice(-1);
            images.forEach((image, i) => {
              const card = holders[Math.min(i, holders.length - 1)];
              if (!card) return;
              card.toolResult = { success: true, output: '', ...card.toolResult, images: [...(card.toolResult?.images ?? []), image] };
            });
          }
          break;
        }
        const target = toolUseByCallId.get(callId);
        if (target) {
          // Two output shapes: a plain string (shell / apply_patch) or a
          // content-block array (image-producing tools). The array form carries
          // its picture inline, so it goes through the block splitter instead of
          // being stringified into the transcript.
          const blocks = Array.isArray(p.output)
            ? parseToolOutputBlocks(p.output as unknown[], imageContext, sessionId, acc.generatedImageUrls)
            : null;
          const parsed = parseFunctionCallOutput(blocks
            ? blocks.output
            : typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? ''), target.toolName);
          if (open?.kind === 'CommandExecution' && typeof target.toolInput?.command === 'string'
            && (YIELDED_EXEC_RE.test(parsed.output) || CUT_OFF_OUTPUT_RE.test(parsed.output))) {
            // A command Stop cut off lands the same way, after the turn's
            // `turn_aborted` ([observed] 0.164.0 — `failed`, `exit_code: -1`).
            // Bounded: a command whose item never lands just keeps its card.
            state.yieldedShells = [...(state.yieldedShells ?? []), { callId, command: target.toolInput.command }].slice(-32);
          }
          const { success } = parsed;
          const output = capToolOutput(parsed.output);
          target.toolResult = {
            ...(target.toolResult?.success === false && success
              ? target.toolResult
              : success ? { success, output } : { success, error: output }),
            ...(blocks && blocks.images.length > 0 ? { images: blocks.images } : {}),
          };
          if (target.toolName === 'request_user_input' && typeof p.output === 'string') {
            restoreBlockingQuestion(target, p.output);
          }
          const started = new Date(target.timestamp).getTime();
          const ended = new Date(timestamp).getTime();
          if (target.toolDuration === undefined && Number.isFinite(started) && Number.isFinite(ended) && ended >= started) {
            target.toolDuration = ended - started;
          }
        } else {
          log.debug(`function_call_output without matching function_call (call_id=${callId})`);
        }
        break;
      }
      case 'reasoning':
        // encrypted_content is opaque by design — skip, no placeholder
        break;
      default:
        break;
    }
  }
}

/**
 * Parse one chunk of complete JSONL lines: pass 1 (prompt-event harvest) then
 * pass 2 (transform), both over the chunk, with `state`/`acc` carrying the
 * cross-chunk context. Appends into `acc.messages`; a tool output whose call
 * lives in an EARLIER chunk merges onto the accumulated message.
 */
export function parseCodexRolloutChunk(
  rawLines: string[],
  state: CodexParseState,
  acc: CodexParseAccumulator,
  sessionId: string,
  imageContext?: CodexImageContext
): void {
  collectUserPromptEvents(rawLines, state);
  restorePendingUserMessages(state, acc);
  transformRolloutLines(rawLines, state, acc, sessionId, imageContext);
}

/** Lines per event-loop yield during a full-file sweep. Also flushes after any
 *  giant line so a run of multi-MB tool outputs cannot monopolize the loop. */
const STREAM_BATCH_LINES = 500;
const GIANT_LINE_BYTES = 512 * 1024;

const yieldLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Stream a JSONL file through `onBatch` in bounded batches with loop yields.
 *  `onBatch` returning `true` stops the read early (the stream is closed).
 *  `endByte` (exclusive) limits the read to a prefix — a fork's cut point. */
async function streamRolloutLines(
  rolloutPath: string,
  onBatch: (lines: string[]) => boolean | void,
  endByte?: number
): Promise<void> {
  if (endByte !== undefined && endByte <= 0) return;
  const stream = createReadStream(rolloutPath, {
    encoding: 'utf-8',
    ...(endByte !== undefined && { end: endByte - 1 }),
  });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let batch: string[] = [];
    for await (const raw of rl) {
      batch.push(raw);
      if (batch.length >= STREAM_BATCH_LINES || raw.length >= GIANT_LINE_BYTES) {
        if (onBatch(batch) === true) return;
        batch = [];
        await yieldLoop();
      }
    }
    if (batch.length > 0) onBatch(batch);
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * Parse a Codex rollout file into the flat HistoryMessage list.
 *
 * Full-file sweep over the chunk machinery: pass 1 streams the whole file for
 * prompt events FIRST (global, order-agnostic — preserves the original
 * semantics exactly), then pass 2 streams it again for the transform. Two
 * bounded streaming reads replace the old accumulate-every-line approach that
 * held a 537MB transcript (and its inline base64) in memory at once; the
 * per-batch yields keep the event loop serving while a giant file parses.
 *
 * @param rolloutPath  absolute path to the rollout JSONL
 * @param sessionId    the Codex threadId (used only for synthesized message ids)
 * @param imageContext enables image-ref restore for attachment-bearing user
 *                     messages (BS-14) — absent ⇒ text restores, image refs
 *                     are skipped (no URL scheme without a project)
 * @param ancestry     a fork's source prefixes, oldest first
 *                     (resolveCodexForkAncestry) — restored ahead of the file
 */
export async function parseCodexRollout(
  rolloutPath: string,
  sessionId: string,
  imageContext?: CodexImageContext,
  ancestry: CodexRolloutSegment[] = []
): Promise<HistoryMessage[]> {
  const state = createCodexParseState();
  for (const segment of ancestry) await collectCodexUserPromptEventsFromFile(segment.path, state, segment.endByte);
  await collectCodexUserPromptEventsFromFile(rolloutPath, state);

  const acc = createCodexParseAccumulator();
  await parseCodexAncestry(ancestry, state, acc, sessionId, imageContext);
  await streamRolloutLines(rolloutPath, (lines) =>
    transformRolloutLines(lines, state, acc, sessionId, imageContext)
  );
  return acc.messages;
}

/**
 * Global pass 1 as a standalone streaming sweep — codexRolloutCache runs this
 * before an offset-exact chunked pass 2, giving a full cold build the same
 * order-agnostic prompt matching as parseCodexRollout. `endByte` limits the
 * sweep to a fork source's prefix.
 */
export async function collectCodexUserPromptEventsFromFile(
  rolloutPath: string,
  state: CodexParseState,
  endByte?: number
): Promise<void> {
  await streamRolloutLines(rolloutPath, (lines) => collectUserPromptEvents(lines, state), endByte);
}

// ---------------------------------------------------------------------------
// Forked threads (RU-08 v2 #1 / ISSUE-171)
// ---------------------------------------------------------------------------

/** A fork source's inherited prefix: `[0, endByte)` of `path`. */
export interface CodexRolloutSegment {
  path: string;
  /** Exclusive byte end — the fork's cut point in its source file. */
  endByte: number;
}

/** Locates a thread's rollout file by thread id (null = proven absent). */
export type CodexRolloutLocator = (threadId: string) => Promise<string | null>;

/** Forks of forks are followed this deep — a guard, not an expected depth. */
const MAX_FORK_DEPTH = 32;
/** The first line (session_meta, base instructions inside) is read up to this size. */
const MAX_SESSION_META_BYTES = 4 * 1024 * 1024;

/**
 * The cut a fork's rollout records into its source, or null when the file is
 * not such a fork. [observed] cli 0.159.3 / 0.164.0: line 0 is the fork's own
 * `session_meta` with `forked_from_id` and `history_base: {thread_id,
 * end_ordinal_exclusive, end_byte_offset}` naming the same source — the
 * source's bytes before `end_byte_offset` are exactly the inherited history.
 * A rollout without that cut (a 0.107-era fork, a sub-agent the engine
 * spawned) already carries the copied history inline, so nothing is followed
 * — prepending it would duplicate every turn.
 */
export async function readCodexForkBase(rolloutPath: string): Promise<{ threadId: string; endByte: number } | null> {
  let first: string;
  const handle = await fsp.open(rolloutPath, 'r');
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) break;
      const piece = buf.subarray(0, bytesRead);
      const nl = piece.indexOf(0x0a);
      chunks.push(nl === -1 ? piece : piece.subarray(0, nl));
      total += bytesRead;
      if (nl !== -1 || total >= MAX_SESSION_META_BYTES) break;
    }
    first = Buffer.concat(chunks).toString('utf-8');
  } finally {
    await handle.close();
  }
  if (!first.includes('"forked_from_id"')) return null;
  let line: RolloutLine;
  try {
    line = JSON.parse(first) as RolloutLine;
  } catch {
    return null;
  }
  const p = line.payload;
  if (line.type !== 'session_meta' || !p) return null;
  const source = p.forked_from_id;
  const base = p.history_base as { thread_id?: unknown; end_byte_offset?: unknown } | undefined;
  if (typeof source !== 'string' || !source || base?.thread_id !== source) return null;
  const endByte = base.end_byte_offset;
  return typeof endByte === 'number' && endByte > 0 ? { threadId: source, endByte } : null;
}

/**
 * A fork's inherited prefixes, oldest first: the source's cut (and the
 * source's own source, for a fork of a fork). Stops — keeping what it has —
 * at a source the locator cannot find (deleted: the fork then restores as its
 * own turns only, as before) or one already visited. Locator errors propagate:
 * the caller decides whether an unreadable store degrades or retries.
 */
export async function resolveCodexForkAncestry(
  rolloutPath: string,
  locate: CodexRolloutLocator
): Promise<CodexRolloutSegment[]> {
  const segments: CodexRolloutSegment[] = [];
  const seen = new Set([path.resolve(rolloutPath)]);
  let current = rolloutPath;
  for (let depth = 0; depth < MAX_FORK_DEPTH; depth++) {
    const base = await readCodexForkBase(current).catch(() => null);
    if (!base) break;
    const source = await locate(base.threadId);
    if (!source || seen.has(path.resolve(source))) break;
    seen.add(path.resolve(source));
    segments.unshift({ path: source, endByte: base.endByte });
    current = source;
  }
  return segments;
}

/** Pass 2 over a fork's inherited prefixes (pass 1 must already cover them). */
export async function parseCodexAncestry(
  ancestry: CodexRolloutSegment[],
  state: CodexParseState,
  acc: CodexParseAccumulator,
  sessionId: string,
  imageContext?: CodexImageContext
): Promise<void> {
  for (const segment of ancestry) {
    await streamRolloutLines(
      segment.path,
      (lines) => transformRolloutLines(lines, state, acc, sessionId, imageContext),
      segment.endByte
    );
  }
}

/**
 * Content search over a rollout (BS-37): true when a conversation message —
 * an assistant reply or a real (non-injected) user prompt, the same text the
 * history restore shows — contains `queryLower` (case-insensitive substring).
 * Developer messages, reasoning and tool calls/outputs are never searched.
 *
 * The gate is the line KIND marker, never the query: a raw-line query match
 * would miss escaped characters (quotes, newlines, `\uXXXX`). Non-message
 * lines — including multi-MB tool outputs — skip JSON.parse entirely. The
 * read stops at the first match. Throws on read failure (caller decides).
 *
 * A prompt shaped exactly like an injected wrapper counts when a prompt event
 * confirms it — the restore's own rule (RU-08 v2 #18). Such a candidate is
 * only held aside; the event sweep runs just when no plain match was found.
 * A fork searches its inherited prefixes too (`ancestry`), as it restores them.
 */
export async function rolloutContainsConversationText(
  rolloutPath: string,
  queryLower: string,
  ancestry: CodexRolloutSegment[] = []
): Promise<boolean> {
  let found = false;
  const wrapperShaped = new Set<string>();
  const scan = (lines: string[]) => {
    for (const raw of lines) {
      if (!raw.includes('"type":"message"')) continue;
      let line: RolloutLine;
      try {
        line = JSON.parse(raw) as RolloutLine;
      } catch {
        continue;
      }
      const p = line.payload;
      if (line.type !== 'response_item' || p?.type !== 'message') continue;
      let text: string;
      let injectedShape = false;
      if (p.role === 'assistant') {
        text = textOf(p);
      } else if (p.role === 'user') {
        text = parseUserContent(p).text;
        injectedShape = isInjectedUserContext(text);
      } else {
        continue;
      }
      if (!text.toLowerCase().includes(queryLower)) continue;
      if (injectedShape) {
        wrapperShaped.add(text);
        continue;
      }
      found = true;
      return true;
    }
  };
  const files: Array<{ path: string; endByte?: number }> = [...ancestry, { path: rolloutPath }];
  for (const file of files) {
    await streamRolloutLines(file.path, scan, file.endByte);
    if (found) return true;
  }
  if (wrapperShaped.size === 0) return false;
  const state = createCodexParseState();
  for (const file of files) await collectCodexUserPromptEventsFromFile(file.path, state, file.endByte);
  return [...wrapperShaped].some((text) => state.realUserPrompts.has(text));
}

/** A tool call a rollout recorded — the card the history restore makes of it. */
export interface CodexRecordedToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/**
 * The tool calls recorded after `fromByte` that belong to the given Codex turns
 * (RU-08 v2 #51) — what a turn had already set going when its app-server died
 * before the live `item/started` came. [observed] 0.164.0: a call is written
 * as a `response_item` whose payload type ends in `_call` (`function_call`,
 * `custom_tool_call`, …) BEFORE its command starts (15–23ms ahead), and the
 * line carries `internal_chat_message_metadata_passthrough.turn_id` — the turn
 * id `turn/start` returns. An empty `turnIds` (the turn's id never arrived)
 * takes every call after `fromByte`; a call without a turn id is kept too.
 *
 * Each call maps through the restore's own transform, so the id (`call_id`),
 * name and input are those of the card the turn-end reload draws. A call kind
 * the restore draws no card for keeps its record type as its name.
 *
 * Null = cannot be told: the file shrank below `fromByte`, a read failed, or a
 * line in range does not parse (cut off mid-write — it may be a call).
 */
export async function readCodexTurnToolCalls(
  rolloutPath: string,
  fromByte: number,
  turnIds: ReadonlySet<string>,
  sessionId: string
): Promise<CodexRecordedToolCall[] | null> {
  try {
    const { size } = await fsp.stat(rolloutPath);
    if (size < fromByte) return null;
    if (size === fromByte) return [];
    const callLines: string[] = [];
    const recordTypes = new Map<string, string>();
    const stream = createReadStream(rolloutPath, { encoding: 'utf-8', start: fromByte, end: size - 1 });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const raw of rl) {
        if (raw.trim() === '') continue;
        let line: RolloutLine;
        try {
          line = JSON.parse(raw) as RolloutLine;
        } catch {
          return null;
        }
        const p = line.payload;
        const kind = typeof p?.type === 'string' ? p.type : '';
        if (line.type !== 'response_item' || !kind.endsWith('_call')) continue;
        const meta = p?.internal_chat_message_metadata_passthrough as { turn_id?: unknown } | undefined;
        const turnId = typeof meta?.turn_id === 'string' ? meta.turn_id : '';
        if (turnId && turnIds.size > 0 && !turnIds.has(turnId)) continue;
        const callId = typeof p?.call_id === 'string' ? p.call_id : typeof p?.id === 'string' ? p.id : '';
        if (!callId) continue;
        callLines.push(raw);
        recordTypes.set(callId, kind);
      }
    } finally {
      rl.close();
      stream.destroy();
    }
    if (callLines.length === 0) return [];
    const acc = createCodexParseAccumulator();
    parseCodexRolloutChunk(callLines, createCodexParseState(), acc, sessionId);
    const calls: CodexRecordedToolCall[] = [];
    for (const message of acc.messages) {
      if (message.type !== 'tool_use' || !recordTypes.has(message.id)) continue;
      calls.push({ id: message.id, name: message.toolName ?? 'tool', input: message.toolInput ?? {} });
      recordTypes.delete(message.id);
    }
    for (const [id, kind] of recordTypes) calls.push({ id, name: kind, input: {} });
    return calls;
  } catch {
    return null;
  }
}
