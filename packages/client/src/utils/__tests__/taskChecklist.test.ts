/**
 * Task-checklist replay tests.
 *
 * The result-text shapes asserted here were verified empirically against the
 * running agent binary — they are the contract this replay depends on.
 */

import { describe, it, expect } from 'vitest';
import type { HistoryMessage } from '@hammoc/shared';
import { CODEX_ASYNC_QUESTION_TOOL } from '@hammoc/shared';
import type { StreamingSegment } from '../../stores/chatStore';
import {
  buildTaskChecklistSnapshots,
  collectTaskToolCalls,
  parseTaskListRows,
  isTaskChecklistTool,
  historyTaskKey,
  streamingTaskKey,
  findSupersededTaskCards,
  taskCardSlotsFromSegments,
  taskCardSlotsFromHistory,
  type TaskToolCall,
  type TaskChecklistRow,
} from '../taskChecklist';

const created = (id: number, subject: string) => `Task #${id} created successfully: ${subject}`;

/** Convenience: replay calls that were all given sequential keys c0, c1, … */
function replay(calls: Array<Omit<TaskToolCall, 'key'>>) {
  const keyed = calls.map((c, i) => ({ ...c, key: `c${i}` }));
  return buildTaskChecklistSnapshots(keyed);
}

describe('isTaskChecklistTool', () => {
  it('covers the four task-list tools only', () => {
    expect(isTaskChecklistTool('TaskCreate')).toBe(true);
    expect(isTaskChecklistTool('TaskUpdate')).toBe(true);
    expect(isTaskChecklistTool('TaskGet')).toBe(true);
    expect(isTaskChecklistTool('TaskList')).toBe(true);
    // Subagent launch + background control tools are a different concern
    expect(isTaskChecklistTool('Task')).toBe(false);
    expect(isTaskChecklistTool('TaskOutput')).toBe(false);
    expect(isTaskChecklistTool('TaskStop')).toBe(false);
    expect(isTaskChecklistTool('TodoWrite')).toBe(false);
  });
});

describe('parseTaskListRows', () => {
  it('parses rows and keeps brackets that belong to the subject', () => {
    expect(parseTaskListRows('#1 [in_progress] [probe] verify\n#2 [pending] second')).toEqual([
      { id: '1', subject: '[probe] verify', status: 'in_progress' },
      { id: '2', subject: 'second', status: 'pending' },
    ]);
  });

  it('ignores lines whose bracket token is not a known status', () => {
    expect(parseTaskListRows('#1 [bogus] nope\nstray line\n#2 [completed] ok')).toEqual([
      { id: '2', subject: 'ok', status: 'completed' },
    ]);
  });
});

describe('buildTaskChecklistSnapshots', () => {
  it('accumulates creates so each event shows the whole list so far', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskCreate', toolInput: { subject: 'B' }, output: created(2, 'B') },
    ]);

    expect(snaps.get('c0')).toEqual([{ id: '1', subject: 'A', status: 'pending' }]);
    expect(snaps.get('c1')).toEqual([
      { id: '1', subject: 'A', status: 'pending' },
      { id: '2', subject: 'B', status: 'pending' },
    ]);
  });

  it('carries the subject from the create into a later update (the update result has none)', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'Wire the parser' }, output: created(1, 'Wire the parser') },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'in_progress' }, output: 'Updated task #1 status' },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status' },
    ]);

    expect(snaps.get('c1')).toEqual([{ id: '1', subject: 'Wire the parser', status: 'in_progress' }]);
    expect(snaps.get('c2')).toEqual([{ id: '1', subject: 'Wire the parser', status: 'completed' }]);
  });

  it('drops a task when it is deleted', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskCreate', toolInput: { subject: 'B' }, output: created(2, 'B') },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'deleted' }, output: 'Updated task #1 deleted' },
    ]);

    expect(snaps.get('c2')).toEqual([{ id: '2', subject: 'B', status: 'pending' }]);
  });

  it('gives no snapshot when a delete leaves the list empty (card falls back)', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'deleted' }, output: 'Updated task #1 deleted' },
    ]);

    expect(snaps.has('c1')).toBe(false);
  });

  it('orders rows by numeric task id, not by insertion or string order', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'tenth' }, output: created(10, 'tenth') },
      { toolName: 'TaskCreate', toolInput: { subject: 'second' }, output: created(2, 'second') },
    ]);

    expect(snaps.get('c1')?.map((r) => r.id)).toEqual(['2', '10']);
  });

  it('treats TaskList as an authoritative resync of the whole list', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'stale local' }, output: created(1, 'stale local') },
      { toolName: 'TaskList', toolInput: {}, output: '#1 [completed] renamed upstream\n#5 [pending] created elsewhere' },
    ]);

    expect(snaps.get('c1')).toEqual([
      { id: '1', subject: 'renamed upstream', status: 'completed' },
      { id: '5', subject: 'created elsewhere', status: 'pending' },
    ]);
  });

  it('keeps the accumulated list when a TaskList result cannot be parsed', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskList', toolInput: {}, output: 'No tasks found.' },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status' },
    ]);

    // The unparseable list gets no snapshot of its own...
    expect(snaps.has('c1')).toBe(false);
    // ...and must not have wiped what we already knew.
    expect(snaps.get('c2')).toEqual([{ id: '1', subject: 'A', status: 'completed' }]);
  });

  it('shows the list so far while a TaskList call is still running', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskList', toolInput: {} },
    ]);

    expect(snaps.get('c1')).toEqual([{ id: '1', subject: 'A', status: 'pending' }]);
  });

  it('shows an in-flight create optimistically, before its id is known', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskCreate', toolInput: { subject: 'B being created' } },
    ]);

    expect(snaps.get('c1')).toEqual([
      { id: '1', subject: 'A', status: 'pending' },
      { id: '', subject: 'B being created', status: 'pending' },
    ]);
  });

  it('folds TaskGet detail into the list', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskGet', toolInput: { taskId: '1' }, output: 'Task #1: A\nStatus: in_progress\nDescription: x' },
    ]);

    expect(snaps.get('c1')).toEqual([{ id: '1', subject: 'A', status: 'in_progress' }]);
  });

  it('replays a failed call as a no-op and gives it no snapshot', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, failed: true },
      { toolName: 'TaskGet', toolInput: { taskId: '1' }, output: 'Task #1: A\nStatus: pending' },
    ]);

    expect(snaps.has('c1')).toBe(false);
    expect(snaps.get('c2')).toEqual([{ id: '1', subject: 'A', status: 'pending' }]);
  });

  it('labels an update to a task it never saw created by its id', () => {
    const snaps = replay([
      { toolName: 'TaskUpdate', toolInput: { taskId: '3', status: 'completed' }, output: 'Updated task #3 status' },
    ]);

    expect(snaps.get('c0')).toEqual([{ id: '3', subject: '#3', status: 'completed' }]);
  });

  it('is idempotent when the same call is replayed twice (turn-completion overlap)', () => {
    const once = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status' },
    ]);
    const twice = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status' },
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, output: 'Updated task #1 status' },
    ]);

    expect(twice.get('c3')).toEqual(once.get('c1'));
  });

  it('ignores an update that names no task', () => {
    expect(replay([{ toolName: 'TaskUpdate', toolInput: { status: 'completed' } }]).size).toBe(0);
  });

  it('accepts a numeric taskId as well as a string one', () => {
    const snaps = replay([
      { toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A') },
      { toolName: 'TaskUpdate', toolInput: { taskId: 1, status: 'completed' } },
    ]);

    expect(snaps.get('c1')).toEqual([{ id: '1', subject: 'A', status: 'completed' }]);
  });
});

describe('collectTaskToolCalls', () => {
  const historyTool = (id: string, toolName: string, extra: Partial<HistoryMessage> = {}): HistoryMessage => ({
    id,
    type: 'tool_use',
    content: '',
    timestamp: '2026-01-15T10:00:00Z',
    toolName,
    ...extra,
  } as HistoryMessage);

  it('takes settled history first, then the streaming turn', () => {
    const messages = [
      historyTool('m1', 'Read'),
      historyTool('m2', 'TaskCreate', {
        toolInput: { subject: 'A' },
        toolResult: { success: true, output: created(1, 'A') },
      }),
    ];
    const segments: StreamingSegment[] = [
      {
        type: 'tool',
        toolCall: { id: 'toolu_9', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } },
        status: 'completed',
      },
    ];

    expect(collectTaskToolCalls(messages, segments)).toEqual([
      { key: historyTaskKey('m2'), toolName: 'TaskCreate', toolInput: { subject: 'A' }, output: created(1, 'A'), failed: false },
      { key: streamingTaskKey('toolu_9'), toolName: 'TaskUpdate', toolInput: { taskId: '1', status: 'completed' }, output: undefined, failed: false },
    ]);
  });

  it('marks failed history and streaming calls', () => {
    const messages = [
      historyTool('m1', 'TaskUpdate', {
        toolInput: { taskId: '1' },
        toolResult: { success: false, error: 'denied' },
      }),
    ];
    const segments: StreamingSegment[] = [
      { type: 'tool', toolCall: { id: 't2', name: 'TaskCreate', input: { subject: 'B' } }, status: 'error' },
    ];

    const calls = collectTaskToolCalls(messages, segments);
    expect(calls.map((c) => c.failed)).toEqual([true, true]);
  });

  it('ignores non-task tools and non-tool messages', () => {
    const messages = [
      { id: 'u1', type: 'user', content: 'hi', timestamp: '' } as HistoryMessage,
      historyTool('m1', 'Bash'),
      historyTool('m2', 'TaskOutput'),
    ];
    const segments: StreamingSegment[] = [
      { type: 'text', content: 'hello' },
      { type: 'tool', toolCall: { id: 't1', name: 'Grep' }, status: 'completed' },
    ];

    expect(collectTaskToolCalls(messages, segments)).toEqual([]);
  });
});

describe('findSupersededTaskCards', () => {
  const checklist = (key: string) => ({ kind: 'checklist' as const, key });
  const card = { kind: 'card' as const };
  const hidden = { kind: 'hidden' as const };

  it('collapses a run of consecutive checklist cards to the last one', () => {
    const dropped = findSupersededTaskCards([checklist('a'), checklist('b'), checklist('c')]);
    expect([...dropped].sort()).toEqual(['a', 'b']);
  });

  it('does not collapse across a visible card', () => {
    expect(findSupersededTaskCards([checklist('a'), card, checklist('b')]).size).toBe(0);
  });

  it('treats invisible positions as not breaking a run', () => {
    const dropped = findSupersededTaskCards([checklist('a'), hidden, checklist('b')]);
    expect([...dropped]).toEqual(['a']);
  });

  it('restarts the run after an interruption', () => {
    // a,b collapse → b kept; then a card; then c,d collapse → d kept
    const dropped = findSupersededTaskCards([
      checklist('a'), checklist('b'), card, checklist('c'), checklist('d'),
    ]);
    expect([...dropped].sort()).toEqual(['a', 'c']);
  });

  it('never drops a lone checklist card', () => {
    expect(findSupersededTaskCards([card, checklist('a'), card]).size).toBe(0);
  });
});

describe('taskCardSlotsFromSegments', () => {
  const snapshots = new Map<string, TaskChecklistRow[]>([
    [streamingTaskKey('t1'), [{ id: '1', subject: 'A', status: 'pending' }]],
  ]);
  const isHiddenText = (c: string) => !c.trim();

  it('marks a task card as checklist only when it has a snapshot', () => {
    const segments: StreamingSegment[] = [
      { type: 'tool', toolCall: { id: 't1', name: 'TaskCreate' }, status: 'completed' },
      // task tool without a snapshot → renders as an ordinary card, not collapsible
      { type: 'tool', toolCall: { id: 't2', name: 'TaskUpdate' }, status: 'completed' },
      { type: 'tool', toolCall: { id: 't3', name: 'Bash' }, status: 'completed' },
    ];

    expect(taskCardSlotsFromSegments(segments, snapshots, isHiddenText)).toEqual([
      { kind: 'checklist', key: streamingTaskKey('t1') },
      { kind: 'card' },
      { kind: 'card' },
    ]);
  });

  it('marks empty text segments hidden and real ones visible', () => {
    const segments: StreamingSegment[] = [
      { type: 'text', content: '   ' },
      { type: 'text', content: 'real answer' },
    ];

    expect(taskCardSlotsFromSegments(segments, snapshots, isHiddenText)).toEqual([
      { kind: 'hidden' },
      { kind: 'card' },
    ]);
  });
});

describe('taskCardSlotsFromHistory', () => {
  const msg = (o: Partial<HistoryMessage>): HistoryMessage =>
    ({ id: 'x', type: 'user', content: '', timestamp: '', ...o } as HistoryMessage);

  const snapshots = new Map<string, TaskChecklistRow[]>([
    [historyTaskKey('m1'), [{ id: '1', subject: 'A', status: 'pending' }]],
  ]);

  it('hides merged tool results so they do not break a run', () => {
    const messages = [
      msg({ id: 'm1', type: 'tool_use', toolName: 'TaskCreate' }),
      msg({ id: 'r1', type: 'tool_result', toolResult: { success: true, output: 'ok' } }),
    ];

    expect(taskCardSlotsFromHistory(messages, snapshots)).toEqual([
      { kind: 'checklist', key: historyTaskKey('m1') },
      { kind: 'hidden' },
    ]);
  });

  it('hides a user-denied result but keeps a genuine failure as a card', () => {
    const messages = [
      msg({ id: 'r1', type: 'tool_result', toolResult: { success: false, error: 'User denied permission' } }),
      msg({ id: 'r2', type: 'tool_result', toolResult: { success: false, error: 'boom' } }),
      // RU-03.2.3 v2 #1: a tool's own "Permission denied" is a failure, not a denial
      msg({ id: 'r3', type: 'tool_result', toolResult: { success: false, error: "ls: cannot open directory '/root': Permission denied" } }),
    ];

    expect(taskCardSlotsFromHistory(messages, snapshots)).toEqual([
      { kind: 'hidden' },
      { kind: 'card' },
      { kind: 'card' },
    ]);
  });

  it('treats a task tool without a snapshot as an ordinary card', () => {
    const messages = [msg({ id: 'm9', type: 'tool_use', toolName: 'TaskUpdate' })];
    expect(taskCardSlotsFromHistory(messages, snapshots)).toEqual([{ kind: 'card' }]);
  });

  // RU-03.1 v2 #19: what the history list never draws in place must not break a run —
  // a task notification without a status, and a Codex async question.
  it('hides the messages the list drops, so two checklist calls around them still collapse', () => {
    const twoSnapshots = new Map<string, TaskChecklistRow[]>([
      [historyTaskKey('m1'), [{ id: '1', subject: 'A', status: 'pending' }]],
      [historyTaskKey('m2'), [{ id: '1', subject: 'A', status: 'completed' }]],
    ]);
    const messages = [
      msg({ id: 'm1', type: 'tool_use', toolName: 'TaskCreate' }),
      msg({ id: 'n1', type: 'task_notification' }),
      msg({ id: 'q1', type: 'tool_use', toolName: CODEX_ASYNC_QUESTION_TOOL }),
      msg({ id: 'm2', type: 'tool_use', toolName: 'TaskUpdate' }),
      msg({ id: 'n2', type: 'task_notification', taskStatus: 'completed' }),
    ];

    const slots = taskCardSlotsFromHistory(messages, twoSnapshots);

    expect(slots.slice(1, 3)).toEqual([{ kind: 'hidden' }, { kind: 'hidden' }]);
    // A notification WITH a status is drawn — it stays a card.
    expect(slots[4]).toEqual({ kind: 'card' });
    expect([...findSupersededTaskCards(slots)]).toEqual([historyTaskKey('m1')]);
  });
});
