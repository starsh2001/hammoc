import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { LEDGER_HOLD_INACTIVITY_MS, TRACKER_HOLD_GRACE_MS, resolveLedgerHoldInactivityMs } from '../../services/streamHandler.js';
import { BackgroundTaskTracker } from '../backgroundTaskTracker.js';
import { BG_FOLLOWUP_GRACE_MS, BG_WAIT_TIMEOUT_MS, waitForBackgroundTasksAndFollowUp } from '../backgroundTaskPoller.js';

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

describe('BG_FOLLOWUP_GRACE_MS', () => {
  // Story 47.1 AC4: the poller's follow-up grace and the stream-side tracker
  // hold wait for the SAME event (the auto-resume follow-up's first token), so
  // they must not be two independent literals again. The drift this replaced
  // (8s here vs 30s there) closed turns while their follow-up was still
  // generating. Asserting the derivation is what keeps a future edit honest —
  // the runtime cases below all inject followUpGraceMs explicitly, so nothing
  // else in this file would notice a re-divergence.
  it('is derived from the stream-side tracker hold, not a second literal', () => {
    expect(BG_FOLLOWUP_GRACE_MS).toBe(TRACKER_HOLD_GRACE_MS);
  });
});

describe('BG_WAIT_TIMEOUT_MS', () => {
  // Story 47.3 AC3. Same shape of lock as the grace above, and for the same
  // reason: every runtime case in this file injects `timeoutMs` explicitly, so a
  // re-divergence of the two safety nets' bound would pass the whole suite
  // unnoticed. The comment on LEDGER_HOLD_INACTIVITY_MS promised "both safety
  // nets now share one bound" while the code held two independent literals —
  // this assertion is what makes the sentence true rather than aspirational.
  it('is derived from the stream-side ledger hold, not a second literal', () => {
    expect(BG_WAIT_TIMEOUT_MS).toBe(LEDGER_HOLD_INACTIVITY_MS);
  });

  it('is the fallback only — a resolved watchdog preference overrides it per session', () => {
    // The user-facing preference moved ONLY the ledger side before this story.
    // The call sites now hand the resolved value to the poller as `timeoutMs`;
    // this pins the resolver both call sites use, so "4 hours" cannot mean
    // 4 hours on one net and 30 minutes on the other.
    expect(resolveLedgerHoldInactivityMs(240)).toBe(240 * 60_000);
    expect(resolveLedgerHoldInactivityMs(5)).toBe(5 * 60_000);
    expect(resolveLedgerHoldInactivityMs(undefined)).toBe(BG_WAIT_TIMEOUT_MS);
  });
});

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

  // Story 47.2 (AC3): this per-iteration re-check is what the browser hold path now
  // finally feeds. The loop was never the defect — the missing input was.
  it('returns false when keepRunning flips false', async () => {
    const tracker = waitingTracker('toolu_1');
    let running = true;
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, keepRunning: () => running, ...FAST });
    await sleep(50);
    running = false;
    expect(await wait).toBe(false);
  });

  it('returns false immediately when keepRunning is false on entry (Story 47.2 AC3)', async () => {
    // The check sits at the TOP of the loop, before the first sleep — which is why the
    // chain-drain call site needs no separate entry gate: a stop that arrived before the
    // hold began is caught by the same hook.
    const tracker = waitingTracker('toolu_1');
    const startedAt = Date.now();
    const result = await waitForBackgroundTasksAndFollowUp({ filePath, tracker, keepRunning: () => false, ...FAST });
    expect(result).toBe(false);
    expect(tracker.pending).toBe(1);
    expect(Date.now() - startedAt).toBeLessThan(1000);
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

  // SR-A v2 #2: a card parked on the turn (a follow-up asked for approval) stops the silence
  // budget — reaching it would settle the card as a denial the user never made.
  it('does not time out while a human-input wait is parked, and resumes the budget once it ends', async () => {
    const tracker = waitingTracker('toolu_never');
    let parked = true;
    let settled = false;
    const wait = waitForBackgroundTasksAndFollowUp({
      filePath,
      tracker,
      humanWaitPending: () => parked,
      ...FAST,
      timeoutMs: 200,
    }).then((r) => { settled = true; return r; });
    await sleep(600); // three budgets of silence
    expect(settled).toBe(false);
    parked = false;
    expect(await wait).toBe(false); // the budget runs again once the card is answered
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

  it('a watch with no stream gets one at the first completion notice and re-broadcasts the follow-up through it (RU-01.2.1 v2 #57)', async () => {
    const tracker = waitingTracker('toolu_1');
    const callbacks = { onTaskNotification: vi.fn(), onTextChunk: vi.fn() };
    const onFirstNotification = vi.fn(() => callbacks);
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, onFirstNotification, ...FAST });
    await sleep(60);
    // Nothing is opened before the follow-up begins.
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'stopped turn tail' }]));
    await sleep(80);
    expect(onFirstNotification).not.toHaveBeenCalled();

    appendFileSync(filePath, notificationLine('toolu_1', 'killed'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'the task was stopped — here is what it did' }]));
    expect(await wait).toBe(true);

    expect(onFirstNotification).toHaveBeenCalledTimes(1);
    expect(callbacks.onTaskNotification).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'toolu_1', status: 'killed' }));
    const texts = callbacks.onTextChunk.mock.calls.map((c) => (c[0] as { content: string }).content);
    expect(texts).toEqual(['the task was stopped — here is what it did']);
  });

  it('a watch ends each follow-up at its end_turn while other tasks are still pending, and the next notice opens the next one (RU-01.2.1 v2 verify56 신규-A)', async () => {
    const tracker = waitingTracker('toolu_a', 'toolu_b');
    const first = { onTaskNotification: vi.fn(), onTextChunk: vi.fn() };
    const second = { onTaskNotification: vi.fn(), onTextChunk: vi.fn() };
    const onFirstNotification = vi.fn()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(async () => second);
    const onFollowUpEnd = vi.fn();
    let settled = false;
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, onFirstNotification, onFollowUpEnd, ...FAST })
      .finally(() => { settled = true; });
    await sleep(60);

    // Task A's follow-up ends with task B still pending: that follow-up is over.
    appendFileSync(filePath, notificationLine('toolu_a', 'killed'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'A follow-up done' }]));
    await sleep(200);
    expect(onFollowUpEnd).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false); // the watch goes on for B
    // Nothing between the follow-ups is re-broadcast (back behind the anchor).
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'late flush' }]));
    await sleep(80);

    // B's notice opens the next follow-up on its own stream.
    appendFileSync(filePath, notificationLine('toolu_b'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'B follow-up done' }]));
    expect(await wait).toBe(true);
    expect(onFirstNotification).toHaveBeenCalledTimes(2);
    expect(onFollowUpEnd).toHaveBeenCalledTimes(1); // the last one ends the watch itself
    const texts = (cb: { onTextChunk: ReturnType<typeof vi.fn> }) => cb.onTextChunk.mock.calls.map((c) => (c[0] as { content: string }).content);
    expect(texts(first)).toEqual(['A follow-up done']);
    expect(texts(second)).toEqual(['B follow-up done']);
    expect(second.onTaskNotification).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'toolu_b' }));
  });

  it('a released watch (no stream returned) re-broadcasts nothing', async () => {
    const tracker = waitingTracker('toolu_1');
    const onFirstNotification = vi.fn(() => undefined);
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, onFirstNotification, ...FAST });
    await sleep(60);
    appendFileSync(filePath, notificationLine('toolu_1'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'follow-up' }]));
    expect(await wait).toBe(true);
    expect(onFirstNotification).toHaveBeenCalledTimes(1);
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

  it('reconcile requires a status too — a status-less notification with a matching id resolves nothing (QA 47.4-CONSIST-001)', async () => {
    // Reconcile is a resolution site like every other, so it carries the same
    // eligibility rule: no `<status>` means "progress report", and resolving on
    // one kills a live task. Today's corpus holds no record of this shape (every
    // status-less notification is also id-less), which is precisely why the
    // condition is written down instead of resting on the data staying that way
    // — this case is what keeps it from being a vacuous line.
    appendFileSync(filePath, JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: `<task-notification>\n<task-id>task_p</task-id>\n<tool-use-id>toolu_progress</tool-use-id>\n<event>STEP: still working</event>\n<summary>progress, not completion</summary>`,
    }) + '\n');

    // Written BEFORE the wait starts, so only the startup reconcile can see it —
    // the tail poll reads bytes appended after its snapshot.
    const tracker = waitingTracker('toolu_progress');
    const result = await waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, timeoutMs: 500 });

    expect(result).toBe(false); // times out — nothing here was a completion
    expect(tracker.hasPending('toolu_progress')).toBe(true);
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

  // ── Story 47.3 AC1, branch B (Task 4-B) ──────────────────────────────────
  //
  // This is a lock on something we deliberately did NOT build. The epic assumed
  // a background task launched inside a subagent writes its completion where the
  // poller cannot see it (the per-subagent file), and prescribed either dropping
  // such tasks from the ledger or watching the subagent files. The disk says
  // otherwise: across 57 projects / 4,083 session files, all 2,726
  // <task-notification> records live in MAIN files — none in a subagent file,
  // none on a sidechain — and 151 of 160 subagent-origin launches resolved
  // through a main-file notification (sdk-upstream-issues.md §30). Implementing
  // either prescription would have switched off 151 waits that work.
  //
  // So this case exists to go RED if someone later "optimizes" by excluding
  // subagent-origin tasks or by declaring them unresolvable. It is the only
  // automatic guardian of that non-decision.
  it('resolves a SUBAGENT-origin launch from a MAIN-file notification (§30: this path works — do not remove it)', async () => {
    const tracker = new BackgroundTaskTracker();
    // Born inside a subagent: registration comes from the stream's task_started,
    // which carries no parent_tool_use_id — the tracker cannot know, and by this
    // measurement it does not need to.
    tracker.trackTaskStarted('toolu_sub');
    tracker.markMainEnded();

    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);

    // The subagent's own conversation is sidechain traffic — the poller ignores
    // it (it must not drive main-turn state), including this launch ack.
    appendFileSync(
      filePath,
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_sub', content: [{ type: 'text', text: 'Command running in background with ID: b1.' }] }],
        },
      }) + '\n',
    );
    await sleep(60);
    expect(tracker.pending).toBe(1);

    // ...and the completion notification arrives on the MAIN chain, where the
    // poller is already looking.
    appendFileSync(filePath, notificationLine('toolu_sub'));

    expect(await wait).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  // ── Story 47.4 (AC1, AC4; AC5 columns ②b and ③) ──────────────────────────
  //
  // Shapes are quoted from the corpus by STRUCTURE only (ids, status, tags).
  const MONITOR_PROGRESS = '<task-notification>\n<task-id>task_m1</task-id>\n<event>STEP: waiting for the daemon to come up</event>\n</task-notification>';
  const BOOT_ORPHAN_MULTI = '<task-notification>\n<task-id>task_o1</task-id>\n<task-id>task_o2</task-id>\n<status>stopped</status>\n<summary>No completion record was found for 2 background agents from the previous session</summary>\n</task-notification>';
  const BOOT_ORPHAN_SINGLE = '<task-notification>\n<task-id>task_p1</task-id>\n<status>failed</status>\n<summary>Background agent was running when the previous process exited</summary>\n</task-notification>';

  const userNotificationLine = (content: string) =>
    JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
  const queueOpNotificationLine = (content: string) =>
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content }) + '\n';

  it('resolves on an UNKNOWN status (killed) — the shape that used to wait out the whole timeout', async () => {
    // The parser's status allow-list made a killed notification parse as "not a
    // notification", so its pending id sat here until the cap. 28 such
    // notifications exist in the corpus and every one carries a tool-use-id —
    // this is where the real ghosts were made.
    const tracker = waitingTracker('toolu_k');
    const callbacks = { onTaskNotification: vi.fn() };
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, callbacks, ...FAST });
    await sleep(60);

    appendFileSync(filePath, notificationLine('toolu_k', 'killed'));

    expect(await wait).toBe(true);
    expect(tracker.pending).toBe(0);
    expect(callbacks.onTaskNotification).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'killed', toolUseId: 'toolu_k' }),
    );
  });

  it('a Monitor progress event (no <status>) is inert — nothing resolves, nothing emits, and the sighting itself does not count', async () => {
    // This is the guard on WHERE the status condition sits. It sits at the parse
    // verdict, above the id check, because a "sighting" does more than resolve:
    // it opens the re-broadcast anchor and restarts the follow-up grace clock.
    // Push the condition down into the id branch and 88 progress events per
    // corpus get promoted to sightings — records already delivered live get
    // re-broadcast (the 2026-07-12 shape) and the grace restarts on every step.
    // The two anchor locks above cannot see that: their notifications HAVE a
    // status, so they stay green either way.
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

    // Both record types carry these — exercise both poller branches.
    appendFileSync(filePath, queueOpNotificationLine(MONITOR_PROGRESS));
    appendFileSync(filePath, userNotificationLine(MONITOR_PROGRESS));
    // A record that WOULD be re-broadcast if the anchor had opened.
    appendFileSync(filePath, assistantLine('tool_use', [{ type: 'text', text: 'PRE-ANCHOR' }]));
    await sleep(120);

    expect(tracker.pending).toBe(1);                              // ③ nothing resolved
    expect(callbacks.onTaskNotification).not.toHaveBeenCalled();  // ②b nothing emitted
    expect(callbacks.onTextChunk).not.toHaveBeenCalled();         // the anchor is still shut

    // A real completion opens it, exactly as before this story.
    appendFileSync(filePath, notificationLine('toolu_1'));
    appendFileSync(filePath, assistantLine('end_turn', [{ type: 'text', text: 'POST-ANCHOR' }]));

    expect(await wait).toBe(true);
    const texts = callbacks.onTextChunk.mock.calls.map((c) => (c[0] as { content: string }).content);
    expect(texts).not.toContain('PRE-ANCHOR');
    expect(texts).toContain('POST-ANCHOR');
  });

  it('an id-less notification resolves nothing — no arbitrary victim is picked (AC4)', async () => {
    // Both id-less shapes in the corpus are boot-orphan summaries: they describe
    // a PREVIOUS process's tasks, so they correspond to no current pending at
    // all. The old fallback removed one entry anyway, which resolved the live
    // task and left the finished one as the ghost.
    const tracker = waitingTracker('toolu_live');
    const callbacks = { onTaskNotification: vi.fn() };
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, callbacks, ...FAST, timeoutMs: 700 });
    await sleep(60);

    appendFileSync(filePath, queueOpNotificationLine(BOOT_ORPHAN_MULTI));
    appendFileSync(filePath, userNotificationLine(BOOT_ORPHAN_SINGLE));

    expect(await wait).toBe(false); // times out — nothing here could resolve it
    expect(tracker.hasPending('toolu_live')).toBe(true);
    expect(tracker.pending).toBe(1);
    // ②b: the tool-use-id requirement on the emit stays (forgery surface).
    expect(callbacks.onTaskNotification).not.toHaveBeenCalled();
  });

  it('names WHAT it is waiting on, not just id fragments (AC5)', async () => {
    const tracker = new BackgroundTaskTracker();
    tracker.trackToolUse('toolu_named', { run_in_background: true }, 'Bash');
    tracker.markMainEnded();
    // The poller's wait-start and timeout lines both render this; asserting the
    // source keeps the description from silently degrading back to bare ids.
    expect(tracker.pendingDescriptions).toEqual([expect.stringContaining('Bash:lu_named(request-flag,')]);

    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST });
    await sleep(60);
    appendFileSync(filePath, notificationLine('toolu_named'));
    await wait;
    expect(tracker.pendingDescriptions).toEqual([]);
  });

  it('keeps a record written across two polls whole — neither half is lost (RU-01.1.1 v2 #4)', async () => {
    // The poll read up to the end of the file and moved its cursor past a record
    // still being written: the head failed to parse, the tail was no line start —
    // the completion notice vanished and the wait ran out its whole budget.
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, timeoutMs: 1500 });
    await sleep(60);
    const line = notificationLine('toolu_1');
    const cut = Math.floor(line.length / 2);
    appendFileSync(filePath, line.slice(0, cut));
    await sleep(100); // > pollIntervalMs: one poll sees only the head
    appendFileSync(filePath, line.slice(cut));
    expect(await wait).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  it('starts reading at a line boundary when the wait begins mid-record (RU-01.1.1 v2 #4)', async () => {
    const tracker = waitingTracker('toolu_1');
    const line = notificationLine('toolu_1');
    const cut = Math.floor(line.length / 2);
    appendFileSync(filePath, line.slice(0, cut)); // being written as the wait starts
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, timeoutMs: 1500 });
    await sleep(60);
    appendFileSync(filePath, line.slice(cut));
    expect(await wait).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  it('times out on SILENCE, not on total time — a chain still writing outlives the budget (RU-01.1.1 v2 #5)', async () => {
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, timeoutMs: 400 });
    // ~900ms of steady progress — more than twice the budget, never 400ms of silence.
    for (let i = 0; i < 6; i++) {
      await sleep(150);
      appendFileSync(filePath, JSON.stringify({ type: 'progress', n: i }) + '\n');
    }
    appendFileSync(filePath, notificationLine('toolu_1'));
    expect(await wait).toBe(true);
  });

  it('still times out when the session goes silent, even with an unfinished line pending re-read', async () => {
    const tracker = waitingTracker('toolu_1');
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, timeoutMs: 400 });
    await sleep(60);
    appendFileSync(filePath, '{"type":"user","message":'); // never finished
    const startedAt = Date.now();
    expect(await wait).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  const taskOnlyNotification = (taskId: string, status = 'completed') =>
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: `<task-notification>\n<task-id>${taskId}</task-id>\n<status>${status}</status>\n<summary>resumed agent done</summary>\n</task-notification>` },
    }) + '\n';

  /** A resumed subagent: task_started bound its task id to the resume's tool-use-id. */
  function resumedTracker(): BackgroundTaskTracker {
    const t = new BackgroundTaskTracker();
    t.trackTaskStarted('toolu_resume', 'task_abc');
    t.markMainEnded();
    return t;
  }

  it('resolves a resumed agent from a notice that names only its task (RU-01.1.1 v2 #6)', async () => {
    const tracker = resumedTracker();
    const callbacks = { onTaskNotification: vi.fn() };
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, callbacks, ...FAST, timeoutMs: 1500 });
    await sleep(60);
    appendFileSync(filePath, taskOnlyNotification('task_abc'));
    expect(await wait).toBe(true);
    expect(tracker.pending).toBe(0);
    // The UI emit stays tool-use-id-gated (forgery surface).
    expect(callbacks.onTaskNotification).not.toHaveBeenCalled();
  });

  it('reconciles a task-id-only notice already in the file AFTER the resume launch (RU-01.1.1 v2 #6)', async () => {
    const tracker = resumedTracker();
    appendFileSync(filePath, toolResultLine('toolu_resume', 'Agent resumed in the background'));
    appendFileSync(filePath, taskOnlyNotification('task_abc'));
    const result = await waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, timeoutMs: 1500 });
    expect(result).toBe(true);
    expect(tracker.pending).toBe(0);
  });

  it('does not reconcile a task-id-only notice from an EARLIER run of the same task', async () => {
    // Run 1 of task_abc finished (its notice is further up); run 2 was launched after
    // it and is still going. The old notice must not resolve run 2.
    const tracker = resumedTracker();
    appendFileSync(filePath, taskOnlyNotification('task_abc'));
    appendFileSync(filePath, toolResultLine('toolu_resume', 'Agent resumed in the background'));
    const result = await waitForBackgroundTasksAndFollowUp({ filePath, tracker, ...FAST, timeoutMs: 500 });
    expect(result).toBe(false);
    expect(tracker.hasPending('toolu_resume')).toBe(true);
  });
});

// RU-01.1.1 v2 #30 (G-3 r11-9): the engine writes ONE completion in several record
// forms, and the poller draws the card through the callback builder from each of
// them. Fed the forms the engine really writes (CLI 2.1.322), the card is drawn
// once per task on the stream.
describe('poller × callback builder — one completion card per task (RU-01.1.1 v2 #30)', () => {
  let dir: string;
  let filePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bgpoll30-'));
    filePath = join(dir, 'session.jsonl');
    writeFileSync(filePath, JSON.stringify({ type: 'user', message: { role: 'user', content: 'prompt' } }) + '\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const content = (id: string) =>
    `<task-notification>\n<task-id>task_${id}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<summary>Background command "sleep" completed (exit code 0)</summary>\n</task-notification>`;
  /** An idle engine takes the notice as a new turn: enqueue → dequeue (no body) → injected user message. */
  const idleEngineForms = (id: string) =>
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: content(id) }) + '\n'
    + JSON.stringify({ type: 'queue-operation', operation: 'dequeue' }) + '\n'
    + JSON.stringify({ type: 'user', message: { role: 'user', content: content(id) } }) + '\n';
  /** A busy engine absorbs the notice mid-turn: enqueue → remove (body) → queued_command attachment. */
  const absorbedForms = (id: string) =>
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: content(id) }) + '\n'
    + JSON.stringify({ type: 'queue-operation', operation: 'remove', content: content(id), reason: 'absorbed_mid_turn' }) + '\n'
    + JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: content(id) } }) + '\n';
  const endTurn = JSON.stringify({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'follow-up' }] } }) + '\n';

  function waitingTracker(...ids: string[]): BackgroundTaskTracker {
    const t = new BackgroundTaskTracker();
    for (const id of ids) t.trackToolUse(id, { run_in_background: true });
    t.markMainEnded();
    return t;
  }
  async function builderFor(emit: ReturnType<typeof vi.fn>, stream = { sessionId: 's1', sockets: { size: 1 } }) {
    const { buildStreamCallbacks } = await import('../../handlers/streamCallbacks.js');
    return buildStreamCallbacks({
      emit,
      stream,
      isResuming: true,
      initialSessionId: 's1',
      rekeyStream: () => undefined,
      broadcastStreamChange: vi.fn(),
      notificationService: { shouldNotify: () => false, notifyComplete: vi.fn(), notifyError: vi.fn() },
      engineMode: 'sdk',
      callerMarksMainEnded: true,
    }).callbacks;
  }
  const frames = (emit: ReturnType<typeof vi.fn>) => emit.mock.calls.filter((c) => c[0] === 'system:task-notification').length;

  for (const [shape, forms] of [['an idle engine (enqueue · dequeue · user)', idleEngineForms], ['a mid-turn absorb (enqueue · remove · attachment)', absorbedForms]] as const) {
    it(`a stopped turn's follow-up watch draws ONE card for ${shape} in one tail read`, async () => {
      const emit = vi.fn();
      const tracker = waitingTracker('toolu_x');
      const callbacks = await builderFor(emit);
      const onFirstNotification = vi.fn(() => callbacks);
      const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, onFirstNotification, ...FAST });
      await sleep(60);
      appendFileSync(filePath, forms('toolu_x') + endTurn);
      expect(await wait).toBe(true);

      expect(onFirstNotification).toHaveBeenCalledTimes(1);
      expect(frames(emit)).toBe(1);
    });
  }

  it('the turn-end net re-reading a completion the stream handler already drew adds no second card', async () => {
    const emit = vi.fn();
    const tracker = waitingTracker('toolu_x');
    const callbacks = await builderFor(emit);
    // The stream handler drew the stream-EVENT form on this stream first.
    callbacks.onTaskNotification!({ taskId: 'task_toolu_x', toolUseId: 'toolu_x', status: 'completed' });
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, callbacks, ...FAST });
    await sleep(60);
    appendFileSync(filePath, idleEngineForms('toolu_x') + endTurn);
    expect(await wait).toBe(true);

    expect(frames(emit)).toBe(1);
  });

  it('each follow-up of a watch draws its own task once on its own stream', async () => {
    const emitA = vi.fn();
    const emitB = vi.fn();
    const tracker = waitingTracker('toolu_a', 'toolu_b');
    const a = await builderFor(emitA, { sessionId: 's1', sockets: { size: 1 } });
    const b = await builderFor(emitB, { sessionId: 's1', sockets: { size: 1 } });
    const onFirstNotification = vi.fn().mockImplementationOnce(() => a).mockImplementationOnce(() => b);
    const wait = waitForBackgroundTasksAndFollowUp({ filePath, tracker, onFirstNotification, onFollowUpEnd: vi.fn(), ...FAST });
    await sleep(60);
    appendFileSync(filePath, idleEngineForms('toolu_a') + endTurn);
    await sleep(200);
    appendFileSync(filePath, idleEngineForms('toolu_b') + endTurn);
    expect(await wait).toBe(true);

    expect(frames(emitA)).toBe(1);
    expect(frames(emitB)).toBe(1);
    expect(emitB).toHaveBeenCalledWith('system:task-notification', expect.objectContaining({ toolUseId: 'toolu_b' }));
  });
});
