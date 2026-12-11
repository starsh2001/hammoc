/**
 * Intermediate steps — which messages and live segments the header's
 * hide-intermediate-steps toggle leaves out, and its device-local storage.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import type { HistoryMessage } from '@hammoc/shared';
import type { StreamingSegment } from '../../stores/chatStore';
import {
  findNearestKept,
  isIntermediateMessage,
  isIntermediateSegment,
  readHideIntermediateSteps,
  writeHideIntermediateSteps,
} from '../intermediateSteps';

const msg = (over: Partial<HistoryMessage>): HistoryMessage => ({
  id: 'm', type: 'assistant', content: '', timestamp: '2026-10-08T00:00:00.000Z', ...over,
});

const toolSeg = (name: string, over: Partial<Extract<StreamingSegment, { type: 'tool' }>> = {}): StreamingSegment => ({
  type: 'tool', toolCall: { id: `t-${name}`, name, input: {} }, status: 'completed', ...over,
});

const interactiveSeg = (
  interactionType: 'permission' | 'question',
  status: 'waiting' | 'sending' | 'responded' | 'error',
  toolName = 'Bash',
): StreamingSegment => ({
  type: 'interactive', id: 'i', interactionType, choices: [], status,
  toolCall: { id: 't', name: toolName, input: {} },
});

describe('isIntermediateMessage', () => {
  it('treats tool calls, tool results and task notices as intermediate steps', () => {
    expect(isIntermediateMessage(msg({ type: 'tool_use', toolName: 'Bash' }))).toBe(true);
    expect(isIntermediateMessage(msg({ type: 'tool_use', toolName: 'command_execution' }))).toBe(true);
    expect(isIntermediateMessage(msg({ type: 'tool_result', toolResult: { success: false, error: 'boom' } }))).toBe(true);
    expect(isIntermediateMessage(msg({ type: 'task_notification', taskStatus: 'completed' }))).toBe(true);
  });

  it('keeps the question to the user and the plan they approve', () => {
    expect(isIntermediateMessage(msg({ type: 'tool_use', toolName: 'AskUserQuestion' }))).toBe(false);
    expect(isIntermediateMessage(msg({ type: 'tool_use', toolName: 'ExitPlanMode' }))).toBe(false);
  });

  it('drops a thinking-only assistant message but keeps one that also carries text', () => {
    expect(isIntermediateMessage(msg({ thinking: 'pondering' }))).toBe(true);
    expect(isIntermediateMessage(msg({ thinking: 'pondering', content: 'the answer' }))).toBe(false);
    expect(isIntermediateMessage(msg({ content: 'the answer' }))).toBe(false);
  });

  it('keeps user messages and status lines', () => {
    expect(isIntermediateMessage(msg({ type: 'user', content: 'hi' }))).toBe(false);
    expect(isIntermediateMessage(msg({ type: 'system', subtype: 'abort', content: 'stopped' }))).toBe(false);
    expect(isIntermediateMessage(msg({ type: 'system', subtype: 'compact_boundary' }))).toBe(false);
  });
});

describe('isIntermediateSegment', () => {
  it('treats thinking, finished tool calls, task notices and tool summaries as intermediate steps', () => {
    expect(isIntermediateSegment({ type: 'thinking', content: 'pondering' })).toBe(true);
    expect(isIntermediateSegment(toolSeg('Read'))).toBe(true);
    expect(isIntermediateSegment(toolSeg('Bash', { status: 'pending' }))).toBe(true);
    expect(isIntermediateSegment(toolSeg('Bash', { permissionStatus: 'approved' }))).toBe(true);
    expect(isIntermediateSegment({ type: 'task_notification', taskId: 'x', status: 'completed' })).toBe(true);
    expect(isIntermediateSegment({ type: 'tool_summary', summary: 's', precedingToolUseIds: [] })).toBe(true);
  });

  it('keeps a tool call waiting for permission, and the plan card', () => {
    expect(isIntermediateSegment(toolSeg('Bash', { status: 'pending', permissionStatus: 'waiting' }))).toBe(false);
    expect(isIntermediateSegment(toolSeg('ExitPlanMode', { permissionStatus: 'approved' }))).toBe(false);
  });

  it('keeps question cards, and permission cards until they are answered', () => {
    expect(isIntermediateSegment(interactiveSeg('question', 'responded', 'AskUserQuestion'))).toBe(false);
    expect(isIntermediateSegment(interactiveSeg('permission', 'waiting'))).toBe(false);
    expect(isIntermediateSegment(interactiveSeg('permission', 'error'))).toBe(false);
    expect(isIntermediateSegment(interactiveSeg('permission', 'responded'))).toBe(true);
    expect(isIntermediateSegment(interactiveSeg('permission', 'responded', 'ExitPlanMode'))).toBe(false);
  });

  it('keeps text, steered user messages, status lines and errors', () => {
    expect(isIntermediateSegment({ type: 'text', content: 'answer' })).toBe(false);
    expect(isIntermediateSegment({ type: 'user', content: 'also this' })).toBe(false);
    expect(isIntermediateSegment({ type: 'system', subtype: 'abort', message: 'stopped' })).toBe(false);
    expect(isIntermediateSegment({ type: 'result_error', subtype: 'error', result: 'boom' })).toBe(false);
  });
});

describe('hide-intermediate-steps storage', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to showing everything and remembers the choice on this device', () => {
    expect(readHideIntermediateSteps()).toBe(false);
    writeHideIntermediateSteps(true);
    expect(readHideIntermediateSteps()).toBe(true);
    writeHideIntermediateSteps(false);
    expect(readHideIntermediateSteps()).toBe(false);
  });
});

describe('findNearestKept', () => {
  const never = () => false;
  const conversation: HistoryMessage[] = [
    msg({ id: 'u1', type: 'user', content: 'go' }),
    msg({ id: 'a1', content: 'Looking.' }),
    msg({ id: 't1', type: 'tool_use', toolName: 'Read' }),
    msg({ id: 't2', type: 'tool_use', toolName: 'Bash' }),
    msg({ id: 'n1', type: 'task_notification', taskStatus: 'completed' }),
    msg({ id: 'a2', content: 'Done.' }),
  ];

  it('finds the message the run of steps follows', () => {
    expect(findNearestKept(conversation, 't2', never)).toEqual({ id: 'a1', before: true });
    expect(findNearestKept(conversation, 'n1', never)).toEqual({ id: 'a1', before: true });
  });

  it('falls back to the message after the run when nothing before it stays', () => {
    const fromTop = conversation.slice(2);
    expect(findNearestKept(fromTop, 't1', never)).toEqual({ id: 'a2', before: false });
  });

  it('skips rows the list leaves out anyway, and returns null when nothing stays', () => {
    expect(findNearestKept(conversation, 't2', (m) => m.id === 'a1')).toEqual({ id: 'u1', before: true });
    expect(findNearestKept(conversation.slice(2, 5), 't2', never)).toBeNull();
    expect(findNearestKept(conversation, 'missing', never)).toBeNull();
  });
});
