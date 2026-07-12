import { describe, it, expect } from 'vitest';
import { PromptQueue } from '../promptQueue.js';
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

const msg = (text: string): SDKUserMessage =>
  ({ type: 'user', session_id: '', message: { role: 'user', content: text }, parent_tool_use_id: null } as unknown as SDKUserMessage);

/**
 * Story 38.1 — the persistent prompt queue: yields pushed messages, parks (does
 * NOT end) between turns, and ends only on close().
 */
describe('PromptQueue (Story 38.1)', () => {
  it('yields a message pushed before next() is awaited (buffered)', async () => {
    const q = new PromptQueue();
    q.push(msg('hello'));
    const it = q[Symbol.asyncIterator]();
    const r = await it.next();
    expect(r.done).toBe(false);
    expect((r.value.message as { content: string }).content).toBe('hello');
  });

  it('resolves a parked next() when a message is pushed later', async () => {
    const q = new PromptQueue();
    const it = q[Symbol.asyncIterator]();
    const pending = it.next(); // parks — no message yet
    let settled = false;
    void pending.then(() => { settled = true; });
    // Still parked on the next microtask tick.
    await Promise.resolve();
    expect(settled).toBe(false);

    q.push(msg('later'));
    const r = await pending;
    expect(r.done).toBe(false);
    expect((r.value.message as { content: string }).content).toBe('later');
  });

  it('does NOT end between turns — a parked next() stays pending until close()', async () => {
    const q = new PromptQueue();
    const it = q[Symbol.asyncIterator]();
    const pending = it.next();
    const race = await Promise.race([
      pending.then(() => 'resolved'),
      Promise.resolve('still-pending'),
    ]);
    expect(race).toBe('still-pending');
  });

  it('ends a parked next() with done:true on close()', async () => {
    const q = new PromptQueue();
    const it = q[Symbol.asyncIterator]();
    const pending = it.next();
    q.close();
    const r = await pending;
    expect(r.done).toBe(true);
  });

  it('returns done:true immediately once closed', async () => {
    const q = new PromptQueue();
    q.close();
    const it = q[Symbol.asyncIterator]();
    expect((await it.next()).done).toBe(true);
    expect(q.isClosed).toBe(true);
  });

  it('drops pushes after close (no resurrection)', async () => {
    const q = new PromptQueue();
    q.close();
    q.push(msg('ignored'));
    const it = q[Symbol.asyncIterator]();
    expect((await it.next()).done).toBe(true);
  });

  it('preserves FIFO order for buffered messages', async () => {
    const q = new PromptQueue();
    q.push(msg('one'));
    q.push(msg('two'));
    const it = q[Symbol.asyncIterator]();
    expect(((await it.next()).value!.message as { content: string }).content).toBe('one');
    expect(((await it.next()).value!.message as { content: string }).content).toBe('two');
  });

  it('return() on the iterator closes the queue', async () => {
    const q = new PromptQueue();
    const it = q[Symbol.asyncIterator]();
    await it.return!();
    expect(q.isClosed).toBe(true);
  });
});
