import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { BackgroundTaskTracker } from '../backgroundTaskTracker.js';
import { waitForBackgroundTasksAndFollowUp } from '../backgroundTaskPoller.js';

const FAST = { pollIntervalMs: 20, followUpGraceMs: 150, timeoutMs: 4000 };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function notificationLine(toolUseId: string, status = 'completed'): string {
  const content = `<task-notification>\n<task-id>task_${toolUseId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>bg task</summary>`;
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}

function assistantLine(stopReason: string | null, blocks: unknown[] = [{ type: 'text', text: 'hi' }]): string {
  return JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', stop_reason: stopReason, content: blocks },
  }) + '\n';
}

function toolResultLine(toolUseId: string, text: string): string {
  return JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: [{ type: 'text', text }] }],
    },
  }) + '\n';
}

describe('waitForBackgroundTasksAndFollowUp', () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bgpoll-'));
    filePath = join(dir, 'session.jsonl');
    writeFileSync(filePath, JSON.stringify({ type: 'user', message: { role: 'user', content: 'prompt' } }) + '\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function waitingTracker(...ids: string[]): BackgroundTaskTracker {
    const t = new BackgroundTaskTracker();
    for (const id of ids) t.trackToolUse(id, { run_in_background: true });
    t.markMainEnded();
    return t;
  }

  it('returns true immediately when nothing is pending', async () => {
    const t = new BackgroundTaskTracker();
    t.markMainEnded();
    const result = await waitForBackgroundTasksAndFollowUp({ filePath, tracker: t, ...FAST });
    expect(result).toBe(true);
  });

  it('resolves on task-notification, then returns after grace when no follow-up comes', async () => {
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);
    appendFileSync(filePath, notificationLine('toolu_1', 'stopped'));
    const result = await wait;
    expect(result).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  it('waits for the auto-resume follow-up to reach end_turn', async () => {
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);
    appendFileSync(filePath, notificationLine('toolu_1'));
    appendFileSync(filePath, assistantLine('tool_use', [{ type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: {} }]));

    // Follow-up in flight: must not settle during the grace window.
    let settled = false;
    void wait.then(() => { settled = true; });
    await sleep(400); // > followUpGraceMs
    expect(settled).toBe(false);

    appendFileSync(filePath, toolResultLine('toolu_edit', 'File updated.'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'all fixed' }]));
    const result = await wait;
    expect(result).toBe(true);
  });

  it('re-registers when the follow-up re-engages an agent (SendMessage resume ack)', async () => {
    const tracker = waitingTracker('toolu_agent');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);

    // notification #1 → follow-up that resumes the agent via SendMessage, then ends its turn
    appendFileSync(filePath, notificationLine('toolu_agent'));
    appendFileSync(filePath, assistantLine('tool_use', [{ type: 'tool_use', id: 'toolu_send', name: 'SendMessage', input: { to: 'a1' } }]));
    appendFileSync(
      filePath,
      toolResultLine('toolu_send', 'Agent "a1" had no active task; resumed from transcript in the background with your message.'),
    );
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 're-verifying' }]));

    let settled = false;
    void wait.then(() => { settled = true; });
    await sleep(400);
    // end_turn reached but the resumed agent is pending again — keep waiting
    expect(settled).toBe(false);
    expect(tracker.hasPending('toolu_send')).toBe(true);

    // notification #2 → final follow-up
    appendFileSync(filePath, notificationLine('toolu_send'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'verified clean' }]));
    const result = await wait;
    expect(result).toBe(true);
  });

  it('registers run_in_background tool_use launched inside a follow-up', async () => {
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);
    appendFileSync(filePath, notificationLine('toolu_1'));
    appendFileSync(filePath, assistantLine('tool_use', [{ type: 'tool_use', id: 'toolu_bg2', name: 'Bash', input: { command: 'x', run_in_background: true } }]));
    appendFileSync(filePath, assistantLine('end_turn'));
    await sleep(400);
    expect(tracker.hasPending('toolu_bg2')).toBe(true);

    appendFileSync(filePath, notificationLine('toolu_bg2', 'stopped'));
    const result = await wait;
    expect(result).toBe(true);
  });

  it('ignores sidechain records', async () => {
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);
    // sidechain end_turn must not count as follow-up completion
    appendFileSync(
      filePath,
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'sub' }] } }) + '\n',
    );
    appendFileSync(filePath, notificationLine('toolu_1'));
    const result = await wait;
    expect(result).toBe(true);
  });

  it('returns false on abort', async () => {
    const tracker = waitingTracker('toolu_1');
    const ac = new AbortController();
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, abortSignal: ac.signal, ...FAST });
    await sleep(50);
    ac.abort();
    expect(await wait).toBe(false);
  });

  it('returns false when keepRunning flips false', async () => {
    const tracker = waitingTracker('toolu_1');
    let running = true;
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, keepRunning: () => running, ...FAST });
    await sleep(50);
    running = false;
    expect(await wait).toBe(false);
  });

  it('returns false on timeout with tasks still pending', async () => {
    const tracker = waitingTracker('toolu_never');
    const result = await waitForBackgroundTasksAndFollowUp({
      filePath,
      tracker,
      ...FAST,
      timeoutMs: 300,
    });
    expect(result).toBe(false);
    expect(tracker.pending).toBe(1);
  });

  it('re-broadcasts follow-up records live through the provided callbacks', async () => {
    const tracker = waitingTracker('toolu_1');
    const callbacks = {
      onTaskNotification: vi.fn(),
      onToolUse: vi.fn(),
      onToolResult: vi.fn(),
      onTextChunk: vi.fn(),
      onThinking: vi.fn(),
    };
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, callbacks, ...FAST });
    await sleep(60);

    appendFileSync(filePath, notificationLine('toolu_1'));
    // sidechain record — must NOT be re-broadcast
    appendFileSync(
      filePath,
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { stop_reason: null, content: [{ type: 'text', text: 'sub agent text' }] } }) + '\n',
    );
    appendFileSync(
      filePath,
      assistantLine('tool_use', [
        { type: 'thinking', thinking: 'planning the repair' },
        { type: 'text', text: 'fixing the doc' },
        { type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: { file_path: 'a.md' } },
      ]),
    );
    appendFileSync(filePath, toolResultLine('toolu_edit', 'File updated.'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'all fixed' }]));

    expect(await wait).toBe(true);

    expect(callbacks.onTaskNotification).toHaveBeenCalledWith(
      expect.objectContaining({ toolUseId: 'toolu_1', status: 'completed' }),
    );
    expect(callbacks.onThinking).toHaveBeenCalledWith('planning the repair');
    expect(callbacks.onToolUse).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'toolu_edit', name: 'Edit', status: 'pending' }),
    );
    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      'toolu_edit',
      expect.objectContaining({ success: true, output: 'File updated.' }),
    );
    const texts = callbacks.onTextChunk.mock.calls.map((c) => (c[0] as { content: string }).content);
    expect(texts).toContain('fixing the doc');
    expect(texts).toContain('all fixed');
    expect(texts).not.toContain('sub agent text');
  });

  it('reconciles a ghost pending whose notification is ALREADY in the file at start', async () => {
    // Observed 2026-07-05 (36c5b1ea): a notification was enqueued
    // (queue-operation record) but never injected before the stream closed —
    // the turn ended with the task still pending. The notification bytes
    // predate the poller's snapshot, so only the startup reconcile can see them.
    const enqueuedNotification = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: `<task-notification>\n<task-id>task_g</task-id>\n<tool-use-id>toolu_ghost</tool-use-id>\n<status>completed</status>\n<summary>done earlier</summary>`,
    }) + '\n';
    appendFileSync(filePath, enqueuedNotification);
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'turn over' }]));

    const tracker = waitingTracker('toolu_ghost');
    const startedAt = Date.now();
    const result = await waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });

    expect(result).toBe(true);
    expect(tracker.pending).toBe(0);
    // Resolved by reconcile + follow-up grace — nowhere near the poll timeout
    expect(Date.now() - startedAt).toBeLessThan(FAST.timeoutMs);
  });

  it('reconcile only resolves matching ids — others still wait for live bytes', async () => {
    appendFileSync(filePath, JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: `<task-notification>\n<task-id>task_a</task-id>\n<tool-use-id>toolu_a</tool-use-id>\n<status>completed</status>\n<summary>a done</summary>`,
    }) + '\n');

    const tracker = waitingTracker('toolu_a', 'toolu_b');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);
    // toolu_a already reconciled; toolu_b resolves from a live append
    expect(tracker.hasPending('toolu_a')).toBe(false);
    expect(tracker.hasPending('toolu_b')).toBe(true);

    appendFileSync(filePath, notificationLine('toolu_b'));
    expect(await wait).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  it('resolves from queue-operation/attachment type task-notification records', async () => {
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);

    // SDK writes task-notification as queue-operation (Hammoc chain injection)
    const queueOpLine = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: `<task-notification>\n<task-id>task_1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n<summary>agent done</summary>`,
    }) + '\n';
    appendFileSync(filePath, queueOpLine);
    const result = await wait;
    expect(result).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  it('resolves from attachment type task-notification records', async () => {
    const tracker = waitingTracker('toolu_2');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);

    const attachLine = JSON.stringify({
      type: 'attachment',
      attachment: {
        prompt: `<task-notification>\n<task-id>task_2</task-id>\n<tool-use-id>toolu_2</tool-use-id>\n<status>completed</status>\n<summary>agent done</summary>`,
      },
    }) + '\n';
    appendFileSync(filePath, attachLine);
    const result = await wait;
    expect(result).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  it('does not re-broadcast pre-notification records that raced into the tail', async () => {
    // The SDK flushes the original turn's trailing records to the JSONL
    // slightly AFTER closing the stream — they can land after the poller's
    // size snapshot. Those records were already delivered live and must not
    // be re-emitted; tracker bookkeeping must still process them.
    const tracker = waitingTracker('toolu_1');
    const callbacks = {
      onTaskNotification: vi.fn(),
      onToolUse: vi.fn(),
      onToolResult: vi.fn(),
      onTextChunk: vi.fn(),
      onThinking: vi.fn(),
    };
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, callbacks, ...FAST });
    await sleep(60);

    // Late flush of the original turn (already streamed live)
    appendFileSync(filePath, assistantLine('tool_use', [
      { type: 'thinking', thinking: 'planning the launch' },
      { type: 'tool_use', id: 'toolu_1', name: 'Task', input: { run_in_background: true } },
    ]));
    appendFileSync(filePath, toolResultLine('toolu_1', 'Async agent launched successfully: a1'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'LAUNCHED' }]));
    await sleep(100);

    expect(callbacks.onTextChunk).not.toHaveBeenCalled();
    expect(callbacks.onToolUse).not.toHaveBeenCalled();
    expect(callbacks.onToolResult).not.toHaveBeenCalled();
    expect(callbacks.onThinking).not.toHaveBeenCalled();
    // Tracking still processed the late records — task remains pending
    expect(tracker.hasPending('toolu_1')).toBe(true);

    // Genuine follow-up after the notification IS re-broadcast
    appendFileSync(filePath, notificationLine('toolu_1'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'follow-up summary' }]));
    expect(await wait).toBe(true);

    const texts = callbacks.onTextChunk.mock.calls.map((c) => (c[0] as { content: string }).content);
    expect(texts).not.toContain('LAUNCHED');
    expect(texts).toContain('follow-up summary');
    expect(callbacks.onTaskNotification).toHaveBeenCalledTimes(1);
  });

  it('does not mistake a late-flushed pre-notification end_turn for the follow-up (2026-07-12 incident shape)', async () => {
    // Incident replay: the notification is ALREADY in the file at start
    // (reconcile resolves it → fullyDone from t0), and the SDK's transcript
    // batcher then flushes the PREVIOUS generation's records — including its
    // end_turn — into the tail. The unfixed net read that flush as "the
    // follow-up completed" and settled in ~0.5s while the real follow-up's
    // first record was 95s away. Follow-up detection must anchor AFTER a
    // notification line seen in the tail.
    appendFileSync(filePath, notificationLine('toolu_late'));
    const tracker = waitingTracker('toolu_late');
    // Wider grace than FAST for a generous assertion margin (deflake): the
    // unfixed code settled ~one poll tick after the late-flush line, far
    // inside this window.
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, followUpGraceMs: 400 });
    let settled = false;
    void wait.then(() => { settled = true; });
    await sleep(80);

    // Late flush of the previous generation (pre-notification content)
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'previous generation' }]));
    await sleep(120);
    // Unfixed code settled here claiming "follow-up complete" — must still be waiting.
    expect(settled).toBe(false);

    // With no real follow-up, it settles via the no-follow-up grace instead.
    expect(await wait).toBe(true);
    expect(tracker.pending).toBe(0);
  });
});
