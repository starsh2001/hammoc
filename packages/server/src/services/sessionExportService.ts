/**
 * Session Export Service
 *
 * Converts a Claude Code session JSONL file into a self-contained Markdown
 * document that preserves ALL conversation branches (edits, rewinds, forks).
 *
 * Unlike sessionService.getSessionMessages — which extracts only the *active*
 * branch for on-screen display — this walks the ENTIRE message tree depth-first
 * and inserts a "branch" divider at every fork, so every alternative path the
 * user ever explored is included. The underlying tree-building primitives
 * (buildRawMessageTree / groupRawChildrenIntoBranches / repairPostCompactParenting)
 * are reused verbatim so the export structure matches what the chat view derives.
 */

import { existsSync } from 'fs';
import type {
  RawJSONLMessage,
  ContentBlock,
  HistoryMessage,
  TextContentBlock,
  ThinkingContentBlock,
  ToolUseContentBlock,
  ToolResultContentBlock,
} from '@hammoc/shared';
import { codexQuestionTitles, findCodexCardPicks, sanitizeToolResultContent, TEXT_ATTACHMENT_MIME, type CodexCardPick } from '@hammoc/shared';
import {
  buildRawMessageTree,
  groupRawChildrenIntoBranches,
  repairPostCompactParenting,
  isConversationRoot,
  type RawTreeNode,
} from '../utils/messageTree.js';
import { parseJSONLFile, cleanCommandTags, parseTaskNotification, modelSwitchOfCommand } from './historyParser.js';
import { parseCodexRollout, resolveCodexForkAncestry } from './codexHistoryParser.js';
import { sessionService } from './sessionService.js';

/**
 * Build a map of tool_use block id → tool name across the whole file, so a
 * tool_result (which only carries the id) can be labelled with its tool name.
 */
function buildToolNameMap(raw: RawJSONLMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of raw) {
    if (m.type === 'assistant' && Array.isArray(m.message?.content)) {
      for (const block of m.message!.content) {
        if (block.type === 'tool_use') {
          map.set((block as ToolUseContentBlock).id, (block as ToolUseContentBlock).name);
        }
      }
    } else if (m.type === 'tool_use' && m.toolName) {
      // Legacy inline tool_use format keyed by uuid
      map.set(m.uuid, m.toolName);
    }
  }
  return map;
}

/**
 * Wrap content in a fenced code block whose fence is guaranteed longer than any
 * backtick run inside the content, so embedded code fences can't break out.
 */
function fence(content: string, lang = ''): string {
  const longestRun = (content.match(/`+/g) ?? []).reduce((max, s) => Math.max(max, s.length), 0);
  const bar = '`'.repeat(Math.max(3, longestRun + 1));
  return `${bar}${lang}\n${content}\n${bar}`;
}

/** Collapse a long value into a <details> block; short values stay inline. */
function collapsible(summary: string, body: string): string {
  return `<details><summary>${summary}</summary>\n\n${body}\n\n</details>`;
}

/**
 * Neutralize <details>/<summary> tags in a PROSE body destined for a collapsible
 * wrapper. The body renders as markdown, where a raw closing tag passes through
 * as HTML — it would close the wrapper early and spill the rest of the document
 * out of it (an opening tag would nest). `&lt;` renders back as a literal `<` in
 * prose, so display fidelity is kept. Fenced bodies (tool results) don't need
 * this — fence content is inert in markdown.
 */
function escapeDetailsTags(text: string): string {
  return text.replace(/<(\/?)(details|summary)\b/gi, '&lt;$1$2');
}

function extractText(content: string | ContentBlock[] | undefined): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((b): b is TextContentBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function renderToolUse(block: ToolUseContentBlock): string {
  const input = block.input && Object.keys(block.input).length > 0
    ? `\n\n${fence(JSON.stringify(block.input, null, 2), 'json')}`
    : '';
  return `### 🔧 ${block.name}${input}`;
}

function renderToolResult(block: ToolResultContentBlock, toolNames: Map<string, string>): string {
  const name = toolNames.get(block.tool_use_id);
  const isError = (block as unknown as { is_error?: boolean }).is_error ?? false;
  // An array result is rendered block by block like the rest of the export:
  // text as text, images and documents as a count (the parser drops their
  // bytes — RU-01.1.2 verify27 / RU-09.1.2 v2 #53), anything else as JSON.
  let rawContent = '';
  let imageCount = 0;
  let documentCount = 0;
  if (typeof block.content === 'string') {
    rawContent = block.content;
  } else if (Array.isArray(block.content)) {
    const parts: string[] = [];
    for (const c of block.content as unknown[]) {
      if (typeof c === 'string') { parts.push(c); continue; }
      const type = (c as { type?: unknown } | null)?.type;
      if (type === 'text') {
        const text = (c as { text?: unknown }).text;
        if (typeof text === 'string') parts.push(text);
      } else if (type === 'image') {
        imageCount++;
      } else if (type === 'document') {
        documentCount++;
      } else {
        parts.push(JSON.stringify(c));
      }
    }
    rawContent = parts.join('\n');
  }
  const cleaned = sanitizeToolResultContent(rawContent).trim();
  const notes = [
    imageCount > 0 ? `🖼️ _[${imageCount} image(s) produced]_` : '',
    documentCount > 0 ? `📄 _[${documentCount} document(s) produced]_` : '',
  ].filter(Boolean).join('\n\n');
  if (!cleaned && !notes) return '';
  const summary = `↳ Result${name ? ` · ${name}` : ''}${isError ? ' ⚠️ error' : ''}`;
  return collapsible(summary, [notes, cleaned ? fence(cleaned) : ''].filter(Boolean).join('\n\n'));
}

/**
 * Render one raw message into zero or more Markdown blocks.
 * Returns an empty string for messages that produce no visible output.
 */
function renderMessage(msg: RawJSONLMessage, toolNames: Map<string, string>): string {
  // Skip SDK-injected meta messages (expanded slash commands etc.)
  if (msg.isMeta) return '';

  if (msg.type === 'system') {
    if (msg.subtype === 'compact_boundary') {
      return `\n---\n\n> 🗜️ **${msg.content || 'Conversation compacted'}**\n\n---`;
    }
    return '';
  }

  if (msg.type === 'assistant') {
    const content = msg.message?.content;
    const blocks: string[] = [];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'thinking') {
          const thinking = (block as ThinkingContentBlock).thinking?.trim();
          if (thinking) blocks.push(collapsible('💭 Thinking', escapeDetailsTags(thinking)));
        } else if (block.type === 'text') {
          const text = (block as TextContentBlock).text?.trim();
          if (text && text !== '(no content)') blocks.push(text);
        } else if (block.type === 'tool_use') {
          blocks.push(renderToolUse(block as ToolUseContentBlock));
        }
      }
    } else {
      const text = extractText(content).trim();
      if (text && text !== '(no content)') blocks.push(text);
    }
    if (blocks.length === 0) return '';
    return `## 🤖 Assistant\n\n${blocks.join('\n\n')}`;
  }

  if (msg.type === 'user') {
    const content = msg.message?.content;
    if (Array.isArray(content)) {
      const toolResults = content.filter((b): b is ToolResultContentBlock => b.type === 'tool_result');
      if (toolResults.length > 0) {
        const rendered = toolResults.map((b) => renderToolResult(b, toolNames)).filter(Boolean);
        return rendered.join('\n\n');
      }
      const imageCount = content.filter((b) => b.type === 'image').length;
      const text = extractText(content);
      const notif = parseTaskNotification(text);
      // Story 47.4 (AC2): TWO conditions, not one. Being a notification means it
      // must never fall through to the User block below — exporting the raw XML
      // as user speech is the same defect the history view had. And a
      // notification with no <status> renders nothing at all: the line
      // interpolates the status, so letting it through would export
      // "Background task undefined", and a Monitor progress event is not a
      // completion the export is meant to show in the first place.
      if (notif) return notif.status ? `> 🔔 **Background task ${notif.status}** — ${notif.summary}` : '';
      // The engine's record of a model switch is not user speech either (RU-01.1.2 v2 #15).
      const switchedTo = modelSwitchOfCommand(text);
      if (switchedTo) return modelSwitchLine(switchedTo);
      const cleaned = cleanCommandTags(text);
      const imageNote = imageCount > 0 ? `🖼️ _[${imageCount} image(s) attached]_` : '';
      const body = [imageNote, cleaned].filter(Boolean).join('\n\n');
      if (!body.trim()) return '';
      return `## 👤 User\n\n${body}`;
    }
    const text = extractText(content);
    const notif = parseTaskNotification(text);
    // Same two conditions as the block branch above.
    if (notif) return notif.status ? `> 🔔 **Background task ${notif.status}** — ${notif.summary}` : '';
    const switchedTo = modelSwitchOfCommand(text);
    if (switchedTo) return modelSwitchLine(switchedTo);
    const cleaned = cleanCommandTags(text);
    if (!cleaned.trim()) return '';
    return `## 👤 User\n\n${cleaned}`;
  }

  if (msg.type === 'tool_use') {
    // Legacy inline tool_use
    const input = msg.toolInput && Object.keys(msg.toolInput).length > 0
      ? `\n\n${fence(JSON.stringify(msg.toolInput, null, 2), 'json')}`
      : '';
    return `### 🔧 ${msg.toolName ?? 'tool'}${input}`;
  }

  if (msg.type === 'tool_result') {
    // Legacy inline tool_result
    const body = msg.error || msg.result || '';
    if (!body.trim()) return '';
    return collapsible(`↳ Result${msg.error ? ' ⚠️ error' : ''}`, fence(sanitizeToolResultContent(body)));
  }

  return '';
}

/** The export line of a model switch — the id as the engine was given it. */
function modelSwitchLine(model: string): string {
  return `> 🔀 **Model switched** — \`${model}\``;
}

/** A horizontal branch divider, e.g. "━━━ Branch 2/3 · latest ━━━". */
function branchDivider(index: number, total: number, isLast: boolean): string {
  const bar = '━'.repeat(12);
  const suffix = isLast ? ' · latest' : '';
  return `\n#### ${bar} Branch ${index}/${total}${suffix} ${bar}\n`;
}

/**
 * Depth-first walk that emits every message and, at each fork, a branch divider
 * before each alternative path. Metadata-only branches are still walked so no
 * content is silently dropped.
 *
 * Iterative, like the messageTree walks — a long session's parent chain is
 * thousands deep and recursion overflowed the call stack. Messages and dividers
 * are pushed in reverse so they pop in document order.
 */
function walk(root: RawTreeNode, out: string[], toolNames: Map<string, string>): void {
  const stack: (RawTreeNode | string)[] = [root];
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (typeof item === 'string') {
      out.push(item);
      continue;
    }
    const rendered = renderMessage(item.message, toolNames);
    if (rendered) out.push(rendered);

    const branches = groupRawChildrenIntoBranches(item.children);
    if (branches.length <= 1) {
      const children = branches[0] ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      continue;
    }

    for (let b = branches.length - 1; b >= 0; b--) {
      for (let i = branches[b].length - 1; i >= 0; i--) stack.push(branches[b][i]);
      stack.push(branchDivider(b + 1, branches.length, b === branches.length - 1));
    }
  }
}

export interface SessionMarkdownMeta {
  sessionId: string;
  projectSlug: string;
  sessionName?: string | null;
  exportedAt?: string;
}

function buildHeader(meta: SessionMarkdownMeta, messageCount: number, defaultTitle: string): string {
  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  const title = meta.sessionName || defaultTitle;
  return [
    `# ${title}`,
    '',
    `- **Session**: \`${meta.sessionId}\``,
    `- **Project**: \`${meta.projectSlug}\``,
    `- **Exported**: ${exportedAt}`,
    `- **Messages**: ${messageCount}`,
    '',
    '---',
    '',
  ].join('\n');
}

/**
 * Pure transform: raw JSONL messages → Markdown string containing every branch.
 * Separated from file IO so it can be unit-tested with in-memory fixtures.
 */
export function renderSessionMarkdown(raw: RawJSONLMessage[], meta: SessionMarkdownMeta): string {
  const tree = buildRawMessageTree(raw);
  repairPostCompactParenting(tree);

  const toolNames = buildToolNameMap(raw);
  const messageCount = raw.filter((m) => m.type === 'user' || m.type === 'assistant').length;

  const body: string[] = [];
  const convRoots = tree.roots.filter(isConversationRoot);

  if (convRoots.length > 1) {
    // Multiple conversation roots (e.g. compact epochs or root-level edits):
    // include them all, each under its own segment divider.
    for (let i = 0; i < convRoots.length; i++) {
      body.push(`\n### ▓▓ Conversation root ${i + 1}/${convRoots.length} ▓▓\n`);
      walk(convRoots[i], body, toolNames);
    }
  } else {
    const start = convRoots.length > 0 ? convRoots : tree.roots;
    for (const root of start) {
      walk(root, body, toolNames);
    }
  }

  return buildHeader(meta, messageCount, 'Claude Code Session') + body.join('\n\n') + '\n';
}

/** Markdown blockquote of `text`, one `> ` per line (`>` for blank ones), outer blank lines dropped. */
function quoteMarkdown(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd());
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return '>';
  return lines.map((line) => (line === '' ? '>' : `> ${line}`)).join('\n');
}

/**
 * Render one restored codex HistoryMessage into a Markdown block.
 * The codex transcript is LINEAR (append-only rollout, no branch tree), and the
 * rollout parser has already merged tool results onto their tool_use messages,
 * so this is a flat map — no tree walk, no branch dividers.
 */
function renderCodexMessage(
  msg: HistoryMessage,
  cardPicks: Map<string, CodexCardPick>,
  answered: Set<string>,
): string {
  // A question card is exported once, as the chat view shows it: at its answer —
  // where the pick entered the conversation as the user's message — not where Codex
  // asked. An unanswered question stays as its tool call.
  if (msg.type === 'tool_use' && answered.has(msg.id)) return '';
  const pick = cardPicks.get(msg.id);
  if (msg.type === 'user' && pick !== undefined) {
    // Quote each question with its line structure kept (tables, lists, paragraphs
    // render inside the quote, as in the chat card); a bare `>` line keeps questions
    // apart. Folding to one line is the answer message's rule, not this one's.
    const asked = codexQuestionTitles(pick.question)
      .map(quoteMarkdown)
      .join('\n>\n');
    return `## 👤 User · answered a question card\n\n${asked}\n\n☑️ ${pick.answer}`;
  }
  if (msg.type === 'user') {
    // `images` carries text-attachment chips (rebuilt from the saved-path note)
    // next to real image refs — count only the images, and name the text files.
    const attachments = msg.images ?? [];
    const textFiles = attachments.filter((img) => img.mimeType === TEXT_ATTACHMENT_MIME);
    const imageCount = attachments.length - textFiles.length;
    const imageNote = imageCount > 0 ? `🖼️ _[${imageCount} image(s) attached]_` : '';
    const fileNote = textFiles.length > 0
      ? `📎 _[Attached file(s): ${textFiles.map((f) => f.name).join(', ')}]_`
      : '';
    const body = [imageNote, fileNote, msg.content.trim()].filter(Boolean).join('\n\n');
    if (!body) return '';
    return `## 👤 User\n\n${body}`;
  }

  if (msg.type === 'assistant') {
    const text = msg.content.trim();
    if (!text) return '';
    return `## 🤖 Assistant\n\n${text}`;
  }

  if (msg.type === 'tool_use') {
    const input = msg.toolInput && Object.keys(msg.toolInput).length > 0
      ? `\n\n${fence(JSON.stringify(msg.toolInput, null, 2), 'json')}`
      : '';
    const blocks = [`### 🔧 ${msg.toolName ?? 'tool'}${input}`];
    if (msg.toolResult) {
      const isError = !msg.toolResult.success;
      const resultBody = (isError ? msg.toolResult.error : msg.toolResult.output)?.trim() ?? '';
      const imageCount = msg.toolResult.images?.length ?? 0;
      const imageNote = imageCount > 0 ? `🖼️ _[${imageCount} image(s) produced]_` : '';
      const inner = [resultBody ? fence(resultBody) : '', imageNote].filter(Boolean).join('\n\n');
      if (inner) {
        blocks.push(collapsible(`↳ Result${isError ? ' ⚠️ error' : ''}`, inner));
      }
    }
    return blocks.join('\n\n');
  }

  return '';
}

/**
 * Pure transform: restored codex HistoryMessages → Markdown string.
 * Separated from file IO so it can be unit-tested with in-memory fixtures.
 */
export function renderCodexSessionMarkdown(messages: HistoryMessage[], meta: SessionMarkdownMeta): string {
  const messageCount = messages.filter((m) => m.type === 'user' || m.type === 'assistant').length;
  const cardPicks = findCodexCardPicks(messages);
  const answered = new Set([...cardPicks.values()].map((pick) => pick.question.id));
  const body = messages.map((m) => renderCodexMessage(m, cardPicks, answered)).filter(Boolean);
  return buildHeader(meta, messageCount, 'Codex Session') + body.join('\n\n') + '\n';
}

/**
 * Convert a codex session's rollout store into a Markdown string. Codex history
 * lives in `~/.codex/sessions/...` rollout JSONL (not the Claude projects dir),
 * so this goes through the same rollout locator + parser as the history view.
 * Returns null if the rollout file cannot be located.
 */
export async function exportCodexSessionToMarkdown(
  projectSlug: string,
  sessionId: string,
  opts: { sessionName?: string | null; exportedAt?: string } = {},
): Promise<string | null> {
  // Export keeps its "unlocatable = null" contract; the locator's strict
  // absence-vs-unreadable throw is for the runner's recovery judge (RU-14 #7).
  const rolloutPath = await sessionService.getCodexRolloutPath(projectSlug, sessionId).catch(() => null);
  if (!rolloutPath) return null;

  // A fork exports its source's history ahead of its own turns, as it restores
  // (RU-08 v2 #1); an unreadable store degrades to the fork's own turns.
  const ancestry = await resolveCodexForkAncestry(rolloutPath, sessionService.codexRolloutLocator(projectSlug))
    .catch(() => []);
  const messages = await parseCodexRollout(rolloutPath, sessionId, {
    projectSlug,
    projectDir: sessionService.getProjectDir(projectSlug),
  }, ancestry);
  return renderCodexSessionMarkdown(messages, {
    sessionId,
    projectSlug,
    sessionName: opts.sessionName,
    exportedAt: opts.exportedAt,
  });
}

/**
 * Convert a session's JSONL into a Markdown string containing every branch.
 * Returns null if the session file does not exist.
 */
export async function exportSessionToMarkdown(
  projectSlug: string,
  sessionId: string,
  opts: { sessionName?: string | null; exportedAt?: string } = {},
): Promise<string | null> {
  const filePath = sessionService.getSessionFilePath(projectSlug, sessionId);
  if (!existsSync(filePath)) return null;

  const raw = await parseJSONLFile(filePath);
  return renderSessionMarkdown(raw, {
    sessionId,
    projectSlug,
    sessionName: opts.sessionName,
    exportedAt: opts.exportedAt,
  });
}
