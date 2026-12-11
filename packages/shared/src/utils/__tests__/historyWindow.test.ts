import { describe, it, expect } from 'vitest';
import type { HistoryMessage } from '../../types/history.js';
import {
  HISTORY_WINDOW_SIZE,
  alignWindowStart,
  computeTurnGroups,
  cutHistoryWindow,
  getBaseUuid,
  sliceHistoryPrefix,
  toolBlockIdOf,
  summarizeHistoryPrefix,
} from '../historyWindow.js';
import {
  buildTaskChecklistSnapshots,
  collectHistoryTaskToolCalls,
  replayTaskChecklist,
  type TaskToolCall,
} from '../taskChecklist.js';

const TS = '2026-10-03T00:00:00.000Z';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
}

function msg(id: string, extra: Partial<HistoryMessage> = {}): HistoryMessage {
  return { id, type: 'assistant', content: `c-${id}`, timestamp: TS, ...extra };
}

/** Deep clone — what a JSON round trip (the wire) hands the other side. */
function wire<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/** One assistant turn split into fragments that share a base uuid. */
function turn(n: number, parts: number): HistoryMessage[] {
  const base = uuid(n);
  const out = [msg(base)];
  for (let i = 1; i < parts; i++) out.push(msg(i % 2 ? `${base}-tool-t${n}x${i}` : `${base}-text-${i}`));
  return out;
}

describe('getBaseUuid / computeTurnGroups', () => {
  it('strips split suffixes and groups consecutive fragments', () => {
    const base = uuid(1);
    expect(getBaseUuid(`${base}-text-2`)).toBe(base);
    expect(getBaseUuid(`${base}-tool-toolu_1`)).toBe(base);
    expect(getBaseUuid(`${base}-thinking`)).toBe(base);
    expect(getBaseUuid('user-abc')).toBe('user-abc');
    const groups = computeTurnGroups([...turn(1, 3), msg(uuid(2)), ...turn(3, 2)]);
    expect(groups.map((g) => g.messages.length)).toEqual([3, 1, 2]);
  });
});

describe('alignWindowStart', () => {
  const messages = [msg(uuid(0)), ...turn(1, 4), msg(uuid(2))]; // groups: [0] [1..4] [5]

  it('moves a cut inside a group back to the group start', () => {
    expect(alignWindowStart(messages, 3)).toBe(1);
    expect(alignWindowStart(messages, 4)).toBe(1);
  });

  it('keeps a cut already at a group start', () => {
    expect(alignWindowStart(messages, 1)).toBe(1);
    expect(alignWindowStart(messages, 5)).toBe(5);
  });

  it('clamps to [0, length] and never moves 0 or the end', () => {
    expect(alignWindowStart(messages, 0)).toBe(0);
    expect(alignWindowStart(messages, -3)).toBe(0);
    expect(alignWindowStart(messages, 6)).toBe(6);
    expect(alignWindowStart(messages, 99)).toBe(6);
  });
});

describe('summarizeHistoryPrefix', () => {
  it('collects every field from the prefix only', () => {
    const messages: HistoryMessage[] = [
      msg('u1', { type: 'user', content: '/BMad:agents:pm' }),
      msg('u2', { type: 'user', content: '  /BMad:agents:dev  ' }),
      msg('u3', { type: 'user', content: '/BMad:agents:pm' }),
      msg('u4', { type: 'user', content: 'please run /BMad:agents:qa' }),
      msg('b1', { branchInfo: { total: 2, current: 1, selectionKey: 'k' } }),
      msg('cb', { type: 'system', subtype: 'compact_boundary' }),
      msg('tn', { type: 'task_notification', taskToolUseId: 'toolu_9', taskStatus: 'completed' }),
      msg('t1', { type: 'tool_use', toolName: 'TaskCreate', toolResult: { success: true, output: 'Task #1 created successfully: Write' } }),
      // Past the end — must not count.
      msg('u9', { type: 'user', content: '/BMad:agents:sm' }),
      msg('b9', { branchInfo: { total: 3, current: 0, selectionKey: 'k9' } }),
    ];
    const summary = summarizeHistoryPrefix(messages, 8);
    expect(summary.agentCommands).toEqual(['/BMad:agents:pm', '/BMad:agents:dev']);
    expect(summary.hasBranches).toBe(true);
    expect(summary.onOldBranch).toBe(false);
    expect(summary.hasCompactBoundary).toBe(true);
    expect(summary.taskNotificationToolUseIds).toEqual(['toolu_9']);
    expect(summary.taskChecklist).toEqual([{ id: '1', subject: 'Write', status: 'pending' }]);

    const old = summarizeHistoryPrefix(messages, 10);
    expect(old.agentCommands[0]).toBe('/BMad:agents:sm');
    expect(old.onOldBranch).toBe(true);
  });

  it('is empty for an empty prefix', () => {
    expect(summarizeHistoryPrefix([msg('a')], 0)).toEqual({
      agentCommands: [], hasBranches: false, onOldBranch: false, hasCompactBoundary: false,
      taskChecklist: [], taskNotificationToolUseIds: [], openCodexQuestions: [],
    });
  });

  it('carries the Codex async questions left open in the prefix — answered ones and unrelated replies aside', () => {
    const question = (id: string, title: string) =>
      msg(id, { type: 'tool_use', content: '', toolName: 'request_user_input_async', toolInput: { questions: [{ title, options: ['Red'] }] } });
    const messages = [
      question('q1', 'Which color?'),
      msg('u1', { type: 'user', content: 'Which color? → Red' }), // q1 answered
      question('q2', 'Ship it?'),
      msg('u2', { type: 'user', content: 'also fix the README' }), // unrelated — q2 stays open
      msg('tail'),
    ];
    expect(summarizeHistoryPrefix(messages, 4).openCodexQuestions.map((m) => m.id)).toEqual(['q2']);
  });
});

describe('cutHistoryWindow', () => {
  it('returns the array itself (no summary) when it fits', () => {
    const messages = Array.from({ length: HISTORY_WINDOW_SIZE }, (_, i) => msg(uuid(i)));
    const cut = cutHistoryWindow(messages);
    expect(cut.windowStart).toBe(0);
    expect(cut.messages).toBe(messages);
    expect(cut.prefix).toBeUndefined();
  });

  it('cuts the last N at a turn-group start', () => {
    const messages = [...Array.from({ length: 10 }, (_, i) => msg(uuid(i))), ...turn(100, 5), msg(uuid(200))];
    // length 16, size 3 → desired 13 (inside the 5-fragment group starting at 10)
    const cut = cutHistoryWindow(messages, { size: 3 });
    expect(cut.windowStart).toBe(10);
    expect(cut.messages).toEqual(messages.slice(10));
    expect(cut.prefix).toEqual(summarizeHistoryPrefix(messages, 10));
  });

  it('widens back to the client window start (branch switch)', () => {
    const messages = Array.from({ length: 20 }, (_, i) => msg(uuid(i)));
    expect(cutHistoryWindow(messages, { size: 5, atMost: 7 }).windowStart).toBe(7);
    expect(cutHistoryWindow(messages, { size: 5, atMost: 18 }).windowStart).toBe(15);
    expect(cutHistoryWindow(messages, { size: 5, atMost: 0 }).windowStart).toBe(0);
  });

  it('Infinity reproduces the whole array (rollback)', () => {
    const messages = Array.from({ length: 500 }, (_, i) => msg(uuid(i)));
    expect(cutHistoryWindow(messages, { size: Infinity }).windowStart).toBe(0);
  });
});

describe('sliceHistoryPrefix', () => {
  const messages = Array.from({ length: 30 }, (_, i) => (i === 3
    ? msg(`${uuid(3)}-tool-toolu_target`, { type: 'tool_use', toolName: 'Agent' })
    : msg(uuid(i))));

  it('returns the page before `before` with the summary of what precedes it', () => {
    const page = sliceHistoryPrefix(messages, 20, { size: 5 });
    expect(page.start).toBe(15);
    expect(page.messages).toEqual(messages.slice(15, 20));
    expect(page.prefix).toEqual(summarizeHistoryPrefix(messages, 15));
    expect(page.targetFound).toBeUndefined();
  });

  it('reaches 0 with no summary', () => {
    const page = sliceHistoryPrefix(messages, 4, { size: 5 });
    expect(page.start).toBe(0);
    expect(page.prefix).toBeUndefined();
  });

  it('stretches back to a target tool card', () => {
    const page = sliceHistoryPrefix(messages, 20, { size: 5, toolUseId: 'toolu_target' });
    expect(page.start).toBe(3);
    expect(page.targetFound).toBe(true);
    const missing = sliceHistoryPrefix(messages, 20, { size: 5, toolUseId: 'toolu_nope' });
    expect(missing.start).toBe(15);
    expect(missing.targetFound).toBe(false);
  });

  it('stretches back to a tool card that is the first piece of its record (id = bare record uuid)', () => {
    // Claude Code writes one block per record, so a tool call is usually the first
    // piece and takes the record uuid as its id — only `toolUseId` names the block.
    const firstPiece = messages.map((m, i) => (i === 3
      ? msg(uuid(3), { type: 'tool_use', toolName: 'Bash', toolUseId: 'toolu_first' })
      : m));
    const page = sliceHistoryPrefix(firstPiece, 20, { size: 5, toolUseId: 'toolu_first' });
    expect(page.start).toBe(3);
    expect(page.targetFound).toBe(true);
  });
});

describe('toolBlockIdOf', () => {
  it('prefers the parser toolUseId, then the -tool- suffix, then the id itself', () => {
    expect(toolBlockIdOf(msg(uuid(1), { type: 'tool_use', toolUseId: 'toolu_a' }))).toBe('toolu_a');
    expect(toolBlockIdOf(msg(`${uuid(1)}-tool-toolu_b`, { type: 'tool_use' }))).toBe('toolu_b');
    expect(toolBlockIdOf(msg('call_c', { type: 'tool_use' }))).toBe('call_c');
  });
});

/** xorshift32 — fixed seed, committed (57.1 / 57.2 convention). */
function makeRng(seed: number): () => number {
  let s = seed;
  return () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    return (s >>> 0) / 0x1_0000_0000;
  };
}

/** A random conversation of task-tool calls mixed with other turns. */
function randomConversation(rng: () => number, length: number): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  let n = 0;
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)];
  const statuses = ['pending', 'in_progress', 'completed', 'deleted', undefined] as const;
  while (out.length < length) {
    const base = uuid(++n);
    const kind = rng();
    if (kind < 0.25) {
      out.push(msg(base, { type: 'user', content: pick(['/BMad:agents:pm', '/BMad:agents:dev', 'hello', '/compact']) }));
      continue;
    }
    const fragments = 1 + Math.floor(rng() * 4);
    out.push(msg(base));
    for (let f = 1; f < fragments; f++) {
      const id = String(1 + Math.floor(rng() * 6));
      const tool = pick(['TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'Bash']);
      const failed = rng() < 0.1;
      let output: string | undefined;
      let toolInput: Record<string, unknown> | undefined;
      if (tool === 'TaskCreate') {
        toolInput = { subject: `s${id}` };
        output = rng() < 0.8 ? `Task #${id} created successfully: s${id}` : undefined;
      } else if (tool === 'TaskUpdate') {
        const status = pick(statuses);
        toolInput = { taskId: rng() < 0.9 ? id : 'x', ...(status && { status }), ...(rng() < 0.3 && { subject: `u${id}` }) };
      } else if (tool === 'TaskGet') {
        output = `Task #${id}: g${id}\nStatus: ${pick(['pending', 'in_progress', 'completed'])}`;
      } else if (tool === 'TaskList') {
        output = rng() < 0.2 ? 'No tasks' : `#${id} [completed] l${id}\n#${Number(id) + 1} [pending] l${Number(id) + 1}`;
      }
      out.push(msg(`${base}-tool-${n}x${f}`, {
        type: 'tool_use', toolName: tool, toolInput,
        toolResult: failed ? { success: false, error: 'boom' } : output !== undefined ? { success: true, output } : undefined,
      }));
    }
  }
  return out;
}

describe('property: window + summary ≡ whole conversation (seeded, 400 runs)', () => {
  it('checklist snapshots of window cards match the full replay', () => {
    const rng = makeRng(0x57_3);
    for (let run = 0; run < 400; run++) {
      const messages = randomConversation(rng, 5 + Math.floor(rng() * 60));
      const full = buildTaskChecklistSnapshots(collectHistoryTaskToolCalls(messages));
      const start = alignWindowStart(messages, Math.floor(rng() * (messages.length + 1)));
      // Over the wire, like the real summary.
      const summary = wire(summarizeHistoryPrefix(messages, start));
      const windowCalls: TaskToolCall[] = collectHistoryTaskToolCalls(messages.slice(start));
      const windowed = buildTaskChecklistSnapshots(windowCalls, summary.taskChecklist);
      for (const call of windowCalls) {
        expect(windowed.get(call.key)).toEqual(full.get(call.key));
      }
      // End states agree too, so a live turn continuing either replay sees the same list.
      expect(replayTaskChecklist(windowCalls, summary.taskChecklist).state)
        .toEqual(replayTaskChecklist(collectHistoryTaskToolCalls(messages)).state);
    }
  });

  it('window + successive pages reassemble the canonical, every cut on a group start', () => {
    const rng = makeRng(0x57_31);
    for (let run = 0; run < 200; run++) {
      const messages = randomConversation(rng, 1 + Math.floor(rng() * 120));
      const size = 1 + Math.floor(rng() * 20);
      const cut = cutHistoryWindow(messages, { size });
      let assembled = cut.messages;
      let start = cut.windowStart;
      const starts = [start];
      while (start > 0) {
        const page = sliceHistoryPrefix(messages, start, { size });
        expect(page.start).toBeLessThan(start);
        expect(page.prefix).toEqual(page.start > 0 ? summarizeHistoryPrefix(messages, page.start) : undefined);
        assembled = [...page.messages, ...assembled];
        start = page.start;
        starts.push(start);
      }
      expect(assembled).toEqual(messages);
      for (const s of starts) {
        if (s > 0) expect(getBaseUuid(messages[s].id)).not.toBe(getBaseUuid(messages[s - 1].id));
      }
    }
  });
});
