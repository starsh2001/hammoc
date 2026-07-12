import { describe, it, expect } from 'vitest';
import { BackgroundTaskTracker, isBackgroundLaunchAck } from '../backgroundTaskTracker.js';

describe('BackgroundTaskTracker (id-based)', () => {
  it('tracks by tool_use_id — increment and decrement', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true });
    t.trackToolUse('toolu_2', { run_in_background: true });
    expect(t.pending).toBe(2);
    expect(t.hasPending('toolu_1')).toBe(true);

    t.trackTaskDone('toolu_1');
    expect(t.pending).toBe(1);
    expect(t.hasPending('toolu_1')).toBe(false);
    expect(t.hasPending('toolu_2')).toBe(true);

    t.trackTaskDone('toolu_2');
    expect(t.pending).toBe(0);
  });

  it('ignores tools without run_in_background', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { command: 'ls' });
    t.trackToolUse('toolu_2', { run_in_background: false });
    expect(t.pending).toBe(0);
  });

  it('isWaiting requires mainResponseEnded + pending > 0', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true });
    expect(t.isWaiting).toBe(false);

    t.markMainEnded();
    expect(t.isWaiting).toBe(true);
    expect(t.isFullyDone).toBe(false);

    t.trackTaskDone('toolu_1');
    expect(t.isWaiting).toBe(false);
    expect(t.isFullyDone).toBe(true);
  });

  it('isFullyDone when no background tasks were started', () => {
    const t = new BackgroundTaskTracker();
    t.markMainEnded();
    expect(t.isFullyDone).toBe(true);
    expect(t.isWaiting).toBe(false);
  });

  it('duplicate trackTaskDone for same id is a no-op', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true });
    t.trackTaskDone('toolu_1');
    t.trackTaskDone('toolu_1');
    expect(t.pending).toBe(0);
  });

  it('fallback trackTaskDone without id removes one arbitrary entry', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true });
    t.trackToolUse('toolu_2', { run_in_background: true });
    t.trackTaskDone(); // no id
    expect(t.pending).toBe(1);
  });

  it('fires onChange on every state transition', () => {
    const states: Array<{ pending: number; waiting: boolean }> = [];
    const t = new BackgroundTaskTracker(s => states.push({ ...s }));
    t.trackToolUse('toolu_1', { run_in_background: true });
    t.markMainEnded();
    t.trackTaskDone('toolu_1');
    expect(states).toEqual([
      { pending: 1, waiting: false },
      { pending: 1, waiting: true },
      { pending: 0, waiting: false },
    ]);
  });

  it('pendingToolUseIds exposes the tracked set', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_a', { run_in_background: true });
    t.trackToolUse('toolu_b', { run_in_background: true });
    expect([...t.pendingToolUseIds].sort()).toEqual(['toolu_a', 'toolu_b']);
  });
});

describe('BackgroundTaskTracker (response-side detection)', () => {
  const AGENT_ACK =
    "Async agent launched successfully.\nagentId: a6fd557f3089ab833 (internal ID - do not mention to user.) " +
    'The agent is working in the background. You will be notified automatically when it completes.';
  const BASH_ACK =
    'Command running in background with ID: b4gnq55d5. Output is being written to: C:\\tmp\\x.output. ' +
    'You will be notified when it completes.';
  const SENDMSG_RESUME_ACK =
    '{"success":true,"message":"Agent \\"a6fd\\" had no active task; resumed from transcript in the background with your message. ' +
    "You'll be notified when it finishes.\"}";

  it('registers a pending task from an async-agent launch ack WITHOUT run_in_background', () => {
    const t = new BackgroundTaskTracker();
    // engine decided to background the agent on its own — no request-side flag
    t.trackToolUse('toolu_agent', { description: 'verify', subagent_type: 'bmad-verifier', prompt: '...' }, 'Agent');
    expect(t.pending).toBe(0);

    t.trackToolResult('toolu_agent', AGENT_ACK);
    expect(t.pending).toBe(1);
    expect(t.hasPending('toolu_agent')).toBe(true);

    t.markMainEnded();
    expect(t.isWaiting).toBe(true);
  });

  it('keeps a flag-registered task pending when its launch ack arrives (no double count)', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_bash', { command: 'sleep 60', run_in_background: true }, 'Bash');
    t.trackToolResult('toolu_bash', BASH_ACK);
    expect(t.pending).toBe(1);
  });

  it('resolves a flag-registered task whose result is NOT a launch ack (sync failure/completion)', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_bash', { command: 'definitely-not-a-command', run_in_background: true }, 'Bash');
    t.trackToolResult('toolu_bash', 'zsh: command not found: definitely-not-a-command');
    expect(t.pending).toBe(0);
  });

  it('ignores non-ack results for untracked ids', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolResult('toolu_read', 'file contents here');
    expect(t.pending).toBe(0);
  });

  it('registers a SendMessage resume ack (agent re-engaged under a new tool_use_id)', () => {
    const t = new BackgroundTaskTracker();
    t.markMainEnded();
    t.trackToolResult('toolu_sendmsg', SENDMSG_RESUME_ACK);
    expect(t.pending).toBe(1);
    expect(t.isWaiting).toBe(true);
    t.trackTaskDone('toolu_sendmsg');
    expect(t.isFullyDone).toBe(true);
  });

  it('registers from a task_started stream signal', () => {
    const t = new BackgroundTaskTracker();
    t.trackTaskStarted('toolu_task');
    expect(t.hasPending('toolu_task')).toBe(true);
    t.trackTaskStarted(undefined); // no-op
    expect(t.pending).toBe(1);
    t.trackTaskStarted('toolu_task'); // idempotent
    expect(t.pending).toBe(1);
  });

  it('recognizes all launch ack shapes', () => {
    expect(isBackgroundLaunchAck(AGENT_ACK)).toBe(true);
    expect(isBackgroundLaunchAck(BASH_ACK)).toBe(true);
    expect(isBackgroundLaunchAck(SENDMSG_RESUME_ACK)).toBe(true);
    expect(isBackgroundLaunchAck('Command was manually backgrounded by user with ID: b1.')).toBe(true);
    expect(isBackgroundLaunchAck('Cloud agent launched.\ntaskId: t1')).toBe(true);
    expect(isBackgroundLaunchAck('ok, 2 files changed')).toBe(false);
    expect(isBackgroundLaunchAck('')).toBe(false);
  });

  it('rejects markers buried past the first line (quoted content, not an ack)', () => {
    expect(isBackgroundLaunchAck("const M = [\n  'Async agent launched successfully',\n];")).toBe(false);
    expect(isBackgroundLaunchAck('some output\nCommand running in background with ID: b1')).toBe(false);
  });

  it('does not register when a Read/Grep result merely quotes a marker', () => {
    const t = new BackgroundTaskTracker();
    // Read of a source file that contains the marker literals (e.g. this very module)
    t.trackToolUse('toolu_read', { file_path: 'backgroundTaskTracker.ts' }, 'Read');
    t.trackToolResult('toolu_read', "  'Async agent launched successfully',\n  'Cloud agent launched.',");
    expect(t.pending).toBe(0);

    // Grep content mode puts the marker on the FIRST output line — the tool
    // name gate must reject it even though it passes the first-line anchor
    t.trackToolUse('toolu_grep', { pattern: 'launched' }, 'Grep');
    t.trackToolResult('toolu_grep', "25:  'Async agent launched successfully',\n30:  more");
    expect(t.pending).toBe(0);
  });

  it('does not register when a shell command echoes a marker mid-output', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_cat', { command: 'cat backgroundTaskTracker.ts' }, 'Bash');
    t.trackToolResult('toolu_cat', "export const MARKERS = [\n  'Command running in background with ID:',\n];");
    expect(t.pending).toBe(0);
  });

  it('stays fail-open for results whose tool name was never seen', () => {
    const t = new BackgroundTaskTracker();
    // no trackToolUse — e.g. hypothetical feed miss; a real ack must still register
    t.trackToolResult('toolu_unknown', AGENT_ACK);
    expect(t.hasPending('toolu_unknown')).toBe(true);
  });
});
