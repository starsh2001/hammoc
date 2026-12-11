/**
 * RU-01.1.2 v2 verify9 #13 — a TaskUpdate the engine reports as failed must not change the
 * replayed checklist. The engine returns a failed update as data (structured result
 * `success:false`) with the block's text set to the error and no `is_error`.
 */
import { describe, it, expect } from 'vitest';
import {
  replayTaskChecklist,
  collectHistoryTaskToolCalls,
  isFailedTaskToolResult,
  type TaskToolCall,
} from '../taskChecklist.js';
import type { HistoryMessage } from '../../types/history.js';

let seq = 0;
const call = (c: Omit<TaskToolCall, 'key'>): TaskToolCall => ({ key: `k${seq++}`, ...c });
const created = (id: string, subject: string): TaskToolCall =>
  call({ toolName: 'TaskCreate', toolInput: { subject }, output: `Task #${id} created successfully: ${subject}` });

describe('verify9 #13 · a failed TaskUpdate does not change the checklist', () => {
  it('does not invent a row for an update of a task that does not exist', () => {
    const update = call({ toolName: 'TaskUpdate', toolInput: { taskId: '99', status: 'completed' }, output: 'Task not found' });
    const { snapshots, state } = replayTaskChecklist([update]);
    expect(state).toEqual([]);
    expect(snapshots.has(update.key)).toBe(false);
  });

  it('keeps the status when a TaskCompleted hook blocked the completion', () => {
    const update = call({
      toolName: 'TaskUpdate',
      toolInput: { taskId: '1', status: 'completed' },
      output: 'Blocked by TaskCompleted hook: tests are failing',
    });
    const { snapshots, state } = replayTaskChecklist([created('1', 'A'), update]);
    expect(state).toEqual([{ id: '1', subject: 'A', status: 'pending' }]);
    expect(snapshots.has(update.key)).toBe(false);
  });

  it('keeps the row when the delete failed', () => {
    const update = call({ toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'deleted' }, output: 'Failed to delete task' });
    const { state } = replayTaskChecklist([created('1', 'A'), update]);
    expect(state).toEqual([{ id: '1', subject: 'A', status: 'pending' }]);
  });

  it('still applies a successful update, including one followed by a completion note', () => {
    const { state } = replayTaskChecklist([
      created('1', 'A'),
      created('2', 'B'),
      call({ toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status\n\nTask completed. Call TaskList now.' }),
      call({ toolName: 'TaskUpdate', toolInput: { taskId: '2', status: 'deleted' }, output: 'Updated task #2 deleted' }),
    ]);
    expect(state).toEqual([{ id: '1', subject: 'A', status: 'completed' }]);
  });

  it('still shows a running update (no result yet) right away', () => {
    const { state } = replayTaskChecklist([
      created('1', 'A'),
      call({ toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'in_progress' } }),
    ]);
    expect(state).toEqual([{ id: '1', subject: 'A', status: 'in_progress' }]);
  });

  it('treats a history TaskUpdate whose result failed as a failed call', () => {
    const messages = [
      { id: 'm1', type: 'tool_use', toolName: 'TaskUpdate', toolInput: { taskId: '99', status: 'completed' },
        toolResult: { success: false, error: 'Task not found' }, content: '', timestamp: '2026-11-04T00:00:00Z' },
    ] as unknown as HistoryMessage[];
    expect(collectHistoryTaskToolCalls(messages)[0].failed).toBe(true);
  });
});

describe('verify9 #13 · isFailedTaskToolResult', () => {
  it('recognizes the engine\'s failed TaskUpdate result', () => {
    expect(isFailedTaskToolResult({ success: false, taskId: '99', updatedFields: [], error: 'Task not found' })).toBe(true);
  });

  it('ignores successful, absent and unrelated structured results', () => {
    expect(isFailedTaskToolResult({ success: true, taskId: '1', updatedFields: ['status'] })).toBe(false);
    expect(isFailedTaskToolResult(undefined)).toBe(false);
    expect(isFailedTaskToolResult('Task not found')).toBe(false);
    // SendFeedback's `success` is not a task-tool result.
    expect(isFailedTaskToolResult({ success: false, message: 'x' })).toBe(false);
  });
});
