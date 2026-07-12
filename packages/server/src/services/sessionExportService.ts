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
  TextContentBlock,
  ThinkingContentBlock,
  ToolUseContentBlock,
  ToolResultContentBlock,
} from '@hammoc/shared';
import { sanitizeToolResultContent } from '@hammoc/shared';
import {
  buildRawMessageTree,
  groupRawChildrenIntoBranches,
  repairPostCompactParenting,
  isConversationRoot,
  type RawTreeNode,
} from '../utils/messageTree.js';
import { parseJSONLFile, cleanCommandTags, parseTaskNotification } from './historyParser.js';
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
  const rawContent = typeof block.content === 'string'
    ? block.content
    : Array.isArray(block.content)
      ? block.content.map((c) => (typeof c === 'string' ? c : JSON.stringify(c))).join('\n')
      : '';
  const cleaned = sanitizeToolResultContent(rawContent).trim();
  if (!cleaned) return '';
  const summary = `↳ Result${name ? ` · ${name}` : ''}${isError ? ' ⚠️ error' : ''}`;
  return collapsible(summary, fence(cleaned));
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
      if (notif) {
        return `> 🔔 **Background task ${notif.status}** — ${notif.summary}`;
      }
      const cleaned = cleanCommandTags(text);
      const imageNote = imageCount > 0 ? `🖼️ _[${imageCount} image(s) attached]_` : '';
      const body = [imageNote, cleaned].filter(Boolean).join('\n\n');
      if (!body.trim()) return '';
      return `## 👤 User\n\n${body}`;
    }
    const text = extractText(content);
    const notif = parseTaskNotification(text);
    if (notif) {
      return `> 🔔 **Background task ${notif.status}** — ${notif.summary}`;
    }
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
 */
function walk(node: RawTreeNode, out: string[], toolNames: Map<string, string>): void {
  const rendered = renderMessage(node.message, toolNames);
  if (rendered) out.push(rendered);

  const branches = groupRawChildrenIntoBranches(node.children);
  if (branches.length <= 1) {
    for (const child of branches[0] ?? []) {
      walk(child, out, toolNames);
    }
    return;
  }

  for (let i = 0; i < branches.length; i++) {
    out.push(branchDivider(i + 1, branches.length, i === branches.length - 1));
    for (const child of branches[i]) {
      walk(child, out, toolNames);
    }
  }
}

export interface SessionMarkdownMeta {
  sessionId: string;
  projectSlug: string;
  sessionName?: string | null;
  exportedAt?: string;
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

  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  const title = meta.sessionName || 'Claude Code Session';
  const header = [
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

  return header + body.join('\n\n') + '\n';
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
