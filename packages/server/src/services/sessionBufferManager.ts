/**
 * SessionBufferManager — unified per-session message buffer
 * Story 27.1: Holds history + streaming messages in memory,
 * delivers all message data exclusively via WebSocket.
 */

import type { HistoryMessage } from '@hammoc/shared';
import { ROOT_BRANCH_KEY, COMPACT_MESSAGE_PREFIX, COMPACT_COMMAND_ECHO } from '@hammoc/shared';
import { parseJSONLFile, transformToHistoryMessages } from './historyParser.js';
import { sessionService } from './sessionService.js';
import {
  buildRawMessageTree,
  getActiveRawBranch,
  getDefaultRawBranchSelections,
  repairPostCompactParenting,
} from '../utils/messageTree.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('sessionBufferManager');

/**
 * Stable-sort messages in place by ISO timestamp ascending.
 * Messages without a timestamp are pinned to their current position by using
 * a neighbour's timestamp fallback, so metadata-only nodes never jump to the
 * front or back of the list.
 */
function sortHistoryMessagesByTimestamp(messages: HistoryMessage[]): void {
  const indexed = messages.map((m, i) => ({ m, i, ts: m.timestamp || '' }));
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

export interface SessionBuffer {
  sessionId: string;
  messages: HistoryMessage[];
  streaming: boolean;
}

/**
 * Pick the message that carries root-level (epoch) branch info.
 * The client renders branch pagination only on compact_boundary dividers and
 * visible user bubbles. The chronologically-first message of a compact epoch
 * is one the chat view hides — the SDK stamps the summary echo 1-2ms BEFORE
 * the boundary, and a manual /compact leaves its command echo even earlier —
 * so attaching to messages[0] would pin the pagination onto an invisible
 * message (arrows never render, even in branch viewer mode).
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

export class SessionBufferManager {
  private buffers = new Map<string, SessionBuffer>();

  create(sessionId: string, streaming = false): SessionBuffer {
    const existing = this.buffers.get(sessionId);
    if (existing) {
      existing.streaming = streaming;
      return existing;
    }
    const buffer: SessionBuffer = { sessionId, messages: [], streaming };
    this.buffers.set(sessionId, buffer);
    log.debug(`Buffer created for session ${sessionId}`);
    return buffer;
  }

  get(sessionId: string): SessionBuffer | undefined {
    return this.buffers.get(sessionId);
  }

  setMessages(sessionId: string, messages: HistoryMessage[]): void {
    const buffer = this.buffers.get(sessionId);
    if (!buffer) {
      log.warn(`setMessages: no buffer for session ${sessionId}`);
      return;
    }
    buffer.messages = messages;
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

  async reloadFromJSONL(
    sessionId: string,
    projectSlug: string,
    branchSelections?: Record<string, number>,
  ): Promise<HistoryMessage[]> {
    const filePath = sessionService.getSessionFilePath(projectSlug, sessionId);
    const rawMessages = await parseJSONLFile(filePath);
    if (rawMessages.length === 0) {
      if (!branchSelections) {
        this.setMessages(sessionId, []);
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
    // Stable-sort by timestamp so that sibling subtrees (e.g. real-user flow
    // interleaved with task-notification injections from the queue runner)
    // interleave chronologically instead of the tree-DFS order, which could
    // place a newer subtree entirely before an older one.
    sortHistoryMessagesByTimestamp(historyMessages);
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
    if (!branchSelections) {
      this.setMessages(sessionId, historyMessages);
    }
    log.debug(`reloadFromJSONL: session=${sessionId}, ${historyMessages.length} messages`);
    return historyMessages;
  }

  rekey(oldId: string, newId: string): void {
    const buffer = this.buffers.get(oldId);
    if (!buffer) {
      log.warn(`rekey: no buffer for session ${oldId}`);
      return;
    }
    this.buffers.delete(oldId);
    buffer.sessionId = newId;
    this.buffers.set(newId, buffer);
    log.debug(`Buffer re-keyed: ${oldId} → ${newId}`);
  }

  destroy(sessionId: string): void {
    const deleted = this.buffers.delete(sessionId);
    if (deleted) {
      log.debug(`Buffer destroyed for session ${sessionId}`);
    }
  }

  /** Visible for testing */
  get size(): number {
    return this.buffers.size;
  }
}

export const sessionBufferManager = new SessionBufferManager();
