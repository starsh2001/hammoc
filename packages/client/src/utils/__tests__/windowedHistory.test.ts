/**
 * Story 57.3 (AC 3) — window-size equivalence.
 *
 * For EVERY window start over a fixed conversation, "server prefix summary +
 * judgement over the window" must equal "the whole-conversation judgement,
 * restricted to the window": active agent, branch button, old-branch lock,
 * checklist snapshots, superseded checklist cards, hidden compact echoes.
 */

import { describe, it, expect } from 'vitest';
import type { HistoryMessage, HistoryPrefixSummary, SlashCommand } from '@hammoc/shared';
import { summarizeHistoryPrefix } from '@hammoc/shared';
import {
  conversationHasBranches,
  conversationOnOldBranch,
  findActiveAgent,
  isHiddenCompactEcho,
} from '../windowedHistory';
import {
  buildTaskChecklistSnapshots,
  collectTaskToolCalls,
  findSupersededTaskCards,
  historyTaskKey,
  taskCardSlotsFromHistory,
} from '../taskChecklist';

const commands: SlashCommand[] = [
  { command: '/BMad:agents:pm', name: 'PM', category: 'agent' },
  { command: '/BMad:agents:dev', name: 'DEV', category: 'agent' },
  { command: '/BMad:tasks:create-doc', name: 'create-doc', category: 'task' },
];

const TS = '2026-10-03T00:00:00.000Z';
const U = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const user = (id: string, content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage =>
  ({ id, type: 'user', content, timestamp: TS, ...extra });
const text = (id: string, content = `t-${id}`): HistoryMessage => ({ id, type: 'assistant', content, timestamp: TS });
const tool = (id: string, toolName: string, toolInput: Record<string, unknown>, output?: string, failed = false): HistoryMessage => ({
  id, type: 'tool_use', content: '', timestamp: TS, toolName, toolInput,
  ...(failed ? { toolResult: { success: false, error: 'boom' } } : output !== undefined ? { toolResult: { success: true, output } } : {}),
});

/** A conversation exercising every whole-conversation consumer. */
function fixture(): HistoryMessage[] {
  const a1 = U(1);
  const a2 = U(2);
  const a3 = U(3);
  const a4 = U(4);
  const a5 = U(5);
  return [
    user('u1', '/BMad:agents:pm'),
    text(a1),
    tool(`${a1}-tool-c1`, 'TaskCreate', { subject: 'Parse' }, 'Task #1 created successfully: Parse'),
    tool(`${a1}-tool-c2`, 'TaskCreate', { subject: 'Render' }, 'Task #2 created successfully: Render'),
    text(`${a1}-text-3`),
    user('u2', 'please continue', { branchInfo: { total: 2, current: 1, selectionKey: 'k-u2' } }),
    text(a2),
    tool(`${a2}-tool-u1`, 'TaskUpdate', { taskId: '1', status: 'in_progress' }),
    tool(`${a2}-tool-bash`, 'Bash', { command: 'ls' }, 'ok'),
    tool(`${a2}-tool-u2`, 'TaskUpdate', { taskId: '1', status: 'completed' }),
    tool(`${a2}-tool-u3`, 'TaskUpdate', { taskId: '2', status: 'in_progress' }),
    user('u3', '/compact'),
    { id: 'cb1', type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', timestamp: TS },
    user('u4', '/compact'),
    user('u5', '  /BMad:agents:dev  ', { branchInfo: { total: 3, current: 0, selectionKey: 'k-u5' } }),
    text(a3),
    tool(`${a3}-tool-l1`, 'TaskList', {}, '#1 [completed] Parse\n#2 [in_progress] Render\n#3 [pending] Ship'),
    tool(`${a3}-tool-x`, 'TaskUpdate', { taskId: '3', status: 'deleted' }),
    tool(`${a3}-tool-f`, 'TaskUpdate', { taskId: '2', status: 'completed' }, undefined, true),
    { id: 'tn1', type: 'task_notification', content: 'done', timestamp: TS, taskStatus: 'completed', taskToolUseId: 'c1' },
    user('u6', '/BMad:tasks:create-doc'),
    text(a4),
    tool(`${a4}-tool-g`, 'TaskGet', { taskId: '2' }, 'Task #2: Render\nStatus: completed'),
    tool(`${a4}-tool-c4`, 'TaskCreate', { subject: 'Release' }),
    user('u7', 'what next?'),
    text(a5),
    user('u8', '/compact'),
  ];
}

/** Over the wire, like the real summary. */
const wire = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

function judge(messages: HistoryMessage[], prefix: HistoryPrefixSummary | null) {
  const snapshots = buildTaskChecklistSnapshots(collectTaskToolCalls(messages, []), prefix?.taskChecklist);
  return {
    agent: findActiveAgent(messages, commands, prefix?.agentCommands)?.command ?? null,
    hasBranches: conversationHasBranches(messages, prefix),
    onOldBranch: conversationOnOldBranch(messages, prefix),
    snapshots,
    superseded: findSupersededTaskCards(taskCardSlotsFromHistory(messages, snapshots)),
    hiddenEchoes: messages.filter((_, i) => isHiddenCompactEcho(messages, i, prefix)).map((m) => m.id),
  };
}

describe('window-size equivalence (Story 57.3 AC 3)', () => {
  const full = fixture();
  const whole = judge(full, null);

  it('the fixture exercises every consumer', () => {
    expect(whole.agent).toBe('/BMad:agents:dev');
    expect(whole.hasBranches).toBe(true);
    expect(whole.onOldBranch).toBe(true);
    expect(whole.hiddenEchoes).toEqual(['u4', 'u8']);
    expect(whole.superseded.size).toBeGreaterThan(0);
    expect(whole.snapshots.size).toBeGreaterThan(5);
  });

  for (let start = 0; start <= fixture().length; start++) {
    it(`window start ${start}: prefix summary + window ≡ whole conversation`, () => {
      const window = full.slice(start);
      const prefix = start > 0 ? wire(summarizeHistoryPrefix(full, start)) : null;
      const got = judge(window, prefix);
      const windowIds = new Set(window.map((m) => m.id));
      const inWindow = (key: string) => windowIds.has(key.slice(2));

      expect(got.agent).toBe(whole.agent);
      expect(got.hasBranches).toBe(whole.hasBranches);
      expect(got.onOldBranch).toBe(whole.onOldBranch);
      expect([...got.snapshots.entries()])
        .toEqual([...whole.snapshots.entries()].filter(([key]) => inWindow(key)));
      expect([...got.superseded].sort())
        .toEqual([...whole.superseded].filter(inWindow).sort());
      expect(got.hiddenEchoes).toEqual(whole.hiddenEchoes.filter((id) => windowIds.has(id)));
    });
  }

  it('a live turn continues the seeded replay exactly like the whole one', () => {
    const start = 14;
    const prefix = wire(summarizeHistoryPrefix(full, start));
    const live = [{
      type: 'tool' as const,
      toolCall: { id: 'live-1', name: 'TaskUpdate', input: { taskId: '4', status: 'in_progress' } },
      status: 'completed' as const,
    }];
    const seeded = buildTaskChecklistSnapshots(
      collectTaskToolCalls(full.slice(start), live as never), prefix.taskChecklist,
    );
    const wholeLive = buildTaskChecklistSnapshots(collectTaskToolCalls(full, live as never));
    expect(seeded.get('s:live-1')).toEqual(wholeLive.get('s:live-1'));
    expect(historyTaskKey('x')).toBe('h:x');
  });
});
