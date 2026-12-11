/**
 * Replay buffer: a streaming tool input's repeated whole-input snapshots are
 * folded into one entry, so a long turn's join replay stays the size of the
 * final inputs instead of every intermediate snapshot.
 */

import { describe, it, expect } from 'vitest';
import { bufferStreamEvent } from '../websocket.js';

type Stream = Parameters<typeof bufferStreamEvent>[0];

function newStream(): Stream {
  return { buffer: [] } as unknown as Stream;
}

/** The client's replay rule for a tool card's input, applied in buffer order. */
function replayInputs(buffer: Stream['buffer']): Map<string, Record<string, unknown>> {
  const inputs = new Map<string, Record<string, unknown>>();
  for (const { event, data } of buffer) {
    if (event === 'message:complete') inputs.clear();
    if (event === 'tool:call') {
      const d = data as { id: string; input?: Record<string, unknown> };
      inputs.set(d.id, d.input ?? {});
    }
    if (event === 'tool:input-update') {
      const d = data as { toolCallId: string; input: Record<string, unknown> };
      const cur = inputs.get(d.toolCallId);
      if (cur) inputs.set(d.toolCallId, { ...cur, ...d.input });
    }
    if (event === 'permission:request') {
      const d = data as { toolCall: { id: string; input?: Record<string, unknown> } };
      const cur = inputs.get(d.toolCall.id);
      if (cur && d.toolCall.input) inputs.set(d.toolCall.id, { ...cur, ...d.toolCall.input });
    }
  }
  return inputs;
}

function feed(events: Array<[string, unknown]>) {
  const stream = newStream();
  const raw: Stream['buffer'] = [];
  for (const [event, data] of events) {
    raw.push({ event, data, ts: 0 });
    bufferStreamEvent(stream, event, data);
  }
  return { buffer: stream.buffer, raw };
}

describe('bufferStreamEvent — tool:input-update folding', () => {
  it('keeps one entry per streaming tool input, holding the final input', () => {
    const events: Array<[string, unknown]> = [['tool:call', { id: 't1', name: 'Write', input: {} }]];
    let content = '';
    for (let i = 0; i < 300; i++) {
      content += 'x'.repeat(1000);
      events.push(['tool:input-update', { toolCallId: 't1', input: { file_path: 'a.txt', content } }]);
    }
    events.push(['tool:result', { toolCallId: 't1', result: { success: true } }]);

    const { buffer, raw } = feed(events);

    expect(buffer.map((e) => e.event)).toEqual(['tool:call', 'tool:input-update', 'tool:result']);
    expect((buffer[1].data as { input: { content: string } }).input.content).toHaveLength(300_000);
    expect(JSON.stringify(buffer).length).toBeLessThan(JSON.stringify(raw).length / 100);
    expect(replayInputs(buffer)).toEqual(replayInputs(raw));
  });

  it('folds partial updates with different keys into their merge', () => {
    const { buffer, raw } = feed([
      ['tool:call', { id: 't1', name: 'Edit', input: {} }],
      ['tool:input-update', { toolCallId: 't1', input: { file_path: 'a.ts' } }],
      ['tool:input-update', { toolCallId: 't1', input: { old_string: 'a' } }],
      ['tool:input-update', { toolCallId: 't1', input: { old_string: 'ab', new_string: 'c' } }],
    ]);

    expect(buffer).toHaveLength(2);
    expect((buffer[1].data as { input: unknown }).input).toEqual({ file_path: 'a.ts', old_string: 'ab', new_string: 'c' });
    expect(replayInputs(buffer)).toEqual(replayInputs(raw));
  });

  it('folds interleaved tools independently', () => {
    const { buffer, raw } = feed([
      ['tool:call', { id: 'a', name: 'Write', input: {} }],
      ['tool:call', { id: 'b', name: 'Write', input: {} }],
      ['tool:input-update', { toolCallId: 'a', input: { content: '1' } }],
      ['tool:input-update', { toolCallId: 'b', input: { content: 'x' } }],
      ['thinking:chunk', { content: '...' }],
      ['tool:input-update', { toolCallId: 'a', input: { content: '12' } }],
      ['tool:input-update', { toolCallId: 'b', input: { content: 'xy' } }],
    ]);

    expect(buffer.filter((e) => e.event === 'tool:input-update')).toHaveLength(2);
    expect(replayInputs(buffer)).toEqual(replayInputs(raw));
  });

  it('does not fold across an event that also writes the same tool input', () => {
    const { buffer, raw } = feed([
      ['tool:call', { id: 't1', name: 'Bash', input: {}, provisional: true }],
      ['tool:input-update', { toolCallId: 't1', input: { command: 'l', extra: 1 } }],
      ['tool:call', { id: 't1', name: 'Bash', input: { command: 'ls' } }],
      ['tool:input-update', { toolCallId: 't1', input: { command: 'ls -la' } }],
      ['permission:request', { id: 'p1', toolCall: { id: 't1', name: 'Bash', input: { command: 'ls -la /' } } }],
      ['tool:input-update', { toolCallId: 't1', input: { command: 'ls -la /tmp' } }],
    ]);

    expect(buffer.filter((e) => e.event === 'tool:input-update')).toHaveLength(3);
    expect(replayInputs(buffer)).toEqual(replayInputs(raw));
  });

  it('does not fold across a turn boundary', () => {
    const { buffer } = feed([
      ['tool:call', { id: 't1', name: 'Write', input: {} }],
      ['tool:input-update', { toolCallId: 't1', input: { content: 'a' } }],
      ['message:complete', { id: 'm1' }],
      ['tool:input-update', { toolCallId: 't1', input: { content: 'b' } }],
    ]);

    expect(buffer.map((e) => e.event)).toEqual(['tool:call', 'tool:input-update', 'message:complete', 'tool:input-update']);
    expect((buffer[1].data as { input: unknown }).input).toEqual({ content: 'a' });
  });

  it('keeps the folded entry at its first timestamp so buffer time stays ordered', () => {
    const stream = newStream();
    bufferStreamEvent(stream, 'tool:call', { id: 't1', name: 'Write', input: {} });
    bufferStreamEvent(stream, 'tool:input-update', { toolCallId: 't1', input: { content: 'a' } });
    const firstTs = stream.buffer[1].ts;
    bufferStreamEvent(stream, 'tool:input-update', { toolCallId: 't1', input: { content: 'ab' } });

    expect(stream.buffer[1].ts).toBe(firstTs);
  });
});
