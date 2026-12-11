/**
 * salvageSegmentsToMessages Tests (Story 47.5 — Task 1)
 *
 * The conversion itself is unchanged from its previous home in useStreaming; what is new is that
 * THREE call sites share it, which turned a latent id-collision into a reachable one.
 */

import { describe, it, expect } from 'vitest';
import { salvageSegmentsToMessages } from '../salvageSegments';
import type { StreamingSegment } from '../../stores/chatStore';

describe('salvageSegmentsToMessages', () => {
  describe('id base', () => {
    it("treats the 'pending' placeholder as no id, so two salvages of different turns keep distinct ids", () => {
      const first = salvageSegmentsToMessages(
        [{ type: 'text', content: 'first turn' }],
        'pending',
        1_000,
      );
      const second = salvageSegmentsToMessages(
        [{ type: 'text', content: 'second turn' }],
        'pending',
        2_000,
      );

      expect(first[0].id).not.toBe(second[0].id);
      // Both must survive addMessages' id dedupe — that filter drops by id alone, so a shared base
      // would silently discard the second turn's content with no error and no log.
      const ids = new Set([...first, ...second].map((m) => m.id));
      expect(ids.size).toBe(2);
    });

    it('uses the timestamp base when the message id is null (unchanged behavior)', () => {
      const out = salvageSegmentsToMessages([{ type: 'text', content: 'hi' }], null, 1_234);
      expect(out[0].id).toBe('salvage-1234-text-0');
    });

    it('keeps the existing id conventions when a real message id is present', () => {
      const segments: StreamingSegment[] = [
        { type: 'text', content: 'answer' },
        { type: 'tool', toolCall: { id: 'toolu_9', name: 'Read' }, status: 'pending' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-42', 5_000);

      expect(out[0].id).toBe('msg-42-text-0');
      expect(out[1].id).toBe('msg-42-tool-toolu_9');
    });
  });

  describe('shape', () => {
    it('carries a preceding thinking segment onto the next message and emits a trailing thinking-only message', () => {
      const segments: StreamingSegment[] = [
        { type: 'thinking', content: 'reasoning A' },
        { type: 'text', content: 'answer' },
        { type: 'thinking', content: 'reasoning B' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out).toHaveLength(2);
      expect(out[0]).toMatchObject({ type: 'assistant', content: 'answer', thinking: 'reasoning A' });
      expect(out[1]).toMatchObject({ id: 'msg-1-thinking', content: '', thinking: 'reasoning B' });
    });

    it('attaches tool results only for finished tool calls', () => {
      const segments: StreamingSegment[] = [
        { type: 'tool', toolCall: { id: 't1', name: 'Bash', output: 'ok' }, status: 'completed' },
        { type: 'tool', toolCall: { id: 't2', name: 'Bash', output: 'boom' }, status: 'error' },
        { type: 'tool', toolCall: { id: 't3', name: 'Bash', output: 'ignored' }, status: 'pending' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out[0].toolResult).toEqual({ success: true, output: 'ok', error: undefined });
      expect(out[1].toolResult).toEqual({ success: false, output: undefined, error: 'boom' });
      expect(out[2].toolResult).toBeUndefined();
    });

    it('converts interactive segments as tool calls, falling back to the segment id', () => {
      const segments: StreamingSegment[] = [
        {
          type: 'interactive',
          id: 'int-1',
          interactionType: 'question',
          choices: [],
          status: 'pending',
        },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out[0]).toMatchObject({
        id: 'msg-1-tool-int-1',
        type: 'tool_use',
        toolName: 'AskUserQuestion',
      });
    });

    // History draws a question without a result as unanswered, so an answered one
    // must not lose its answer on the way.
    it('keeps an answered question\'s answer, flattened like buffer replay', () => {
      const question = (id: string, status: 'responded' | 'waiting', response?: string | string[] | Record<string, string | string[]>): StreamingSegment =>
        ({ type: 'interactive', id, interactionType: 'question', choices: [], status, response });
      const segments: StreamingSegment[] = [
        question('q-1', 'responded', 'Yes'),
        question('q-2', 'responded', { 'First?': 'A', 'Second?': ['B', 'C'] }),
        question('q-3', 'waiting'),
        { type: 'interactive', id: 'p-1', interactionType: 'permission', choices: [], status: 'responded', response: 'Approved' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out[0].toolResult).toEqual({ success: true, output: 'Yes' });
      expect(out[1].toolResult).toEqual({ success: true, output: 'A, B, C' });
      expect(out[2].toolResult).toBeUndefined();
      // A permission card's approval is not the tool's output.
      expect(out[3].toolResult).toBeUndefined();
    });
  });

  describe('transient cards', () => {
    it('skips system / tool_summary / task_notification / result_error (never part of the transcript)', () => {
      const segments: StreamingSegment[] = [
        { type: 'system', subtype: 'info', message: 'note' },
        { type: 'tool_summary', summary: 'did stuff', precedingToolUseIds: ['t1'] },
        { type: 'task_notification', taskId: 'task-1', status: 'completed' },
        { type: 'result_error', subtype: 'error', result: 'failed' },
        { type: 'text', content: 'kept' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out).toHaveLength(1);
      expect(out[0].content).toBe('kept');
    });

    it('returns an empty array for no segments', () => {
      expect(salvageSegmentsToMessages([], 'msg-1', 100)).toEqual([]);
    });
  });

  // RU-03.1 v2 #11 / #12 / #13: pieces of the turn the conversion used to drop.
  describe('pieces the turn showed', () => {
    it('keeps a mid-turn steer as a user message at its place (#11), not a dropped one', () => {
      const segments: StreamingSegment[] = [
        { type: 'text', content: 'first' },
        { type: 'user', content: 'also check the tests', timestamp: '2026-10-26T00:00:00.000Z', steerId: 's1' },
        { type: 'user', content: 'dropped steer', steerId: 's2', dropped: true },
        { type: 'text', content: 'second' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out.map((m) => [m.type, m.content])).toEqual([
        ['assistant', 'first'],
        ['user', 'also check the tests'],
        ['assistant', 'second'],
      ]);
      expect(out[1].timestamp).toBe('2026-10-26T00:00:00.000Z');
      expect(new Set(out.map((m) => m.id)).size).toBe(out.length);
    });

    it('keeps the pictures a tool returned (#12)', () => {
      const images = [{ url: '/api/images/a.png', mimeType: 'image/png', name: 'a.png' }];
      const segments: StreamingSegment[] = [
        { type: 'tool', toolCall: { id: 't1', name: 'Screenshot', input: {}, output: '', images }, status: 'completed' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out[0].toolResult?.images).toEqual(images);
    });

    it('keeps every thinking block of a run, not only the last (#13)', () => {
      const segments: StreamingSegment[] = [
        { type: 'thinking', content: 'thinking A' },
        { type: 'thinking', content: 'thinking B' },
        { type: 'text', content: 'answer' },
      ];

      const out = salvageSegmentsToMessages(segments, 'msg-1', 100);

      expect(out.map((m) => m.thinking)).toEqual(['thinking A', 'thinking B']);
      expect(out.map((m) => m.content)).toEqual(['', 'answer']);
      expect(new Set(out.map((m) => m.id)).size).toBe(out.length);
    });
  });
});
