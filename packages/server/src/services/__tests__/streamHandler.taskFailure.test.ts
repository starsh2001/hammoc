/**
 * RU-01.1.2 v2 verify9 #13 — the live path: a TaskUpdate the engine reports as failed
 * (structured `tool_use_result.success:false`, no `is_error`) must reach the card as an error.
 */
import { describe, it, expect, vi } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { StreamCallbacks } from '@hammoc/shared';
import { StreamHandler } from '../streamHandler.js';

async function* stream(messages: unknown[]): AsyncGenerator<SDKMessage, void, unknown> {
  for (const m of messages) yield m as SDKMessage;
}

const init = { type: 'system', subtype: 'init', session_id: 's1', model: 'claude-opus-5-5', cwd: '/p' };
const toolUse = {
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id: 'tu1', name: 'TaskUpdate', input: { taskId: '99', status: 'completed' } }] },
};
const done = { type: 'result', subtype: 'success', result: '', session_id: 's1', uuid: 'r1', is_error: false, usage: {} };
const toolResult = (content: string, toolUseResult: unknown) => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content }] },
  tool_use_result: toolUseResult,
});

describe('verify9 #13 · live TaskUpdate failure', () => {
  it('emits the failed update as an error result', async () => {
    const callbacks: StreamCallbacks = { onToolUse: vi.fn(), onToolResult: vi.fn(), onComplete: vi.fn() };
    await new StreamHandler().processStream(stream([
      init,
      toolUse,
      toolResult('Task not found', { success: false, taskId: '99', updatedFields: [], error: 'Task not found' }),
      done,
    ]), callbacks);
    expect(callbacks.onToolResult).toHaveBeenCalledWith('tu1', { success: false, output: undefined, error: 'Task not found' });
  });

  it('keeps a successful update successful', async () => {
    const callbacks: StreamCallbacks = { onToolUse: vi.fn(), onToolResult: vi.fn(), onComplete: vi.fn() };
    await new StreamHandler().processStream(stream([
      init,
      toolUse,
      toolResult('Updated task #99 status', { success: true, taskId: '99', updatedFields: ['status'] }),
      done,
    ]), callbacks);
    expect(callbacks.onToolResult).toHaveBeenCalledWith('tu1', { success: true, output: 'Updated task #99 status', error: undefined });
  });
});
