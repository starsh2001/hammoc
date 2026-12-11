import { describe, it, expect } from 'vitest';
import { BackgroundTaskTracker, isBackgroundLaunchAck, parseBackgroundLaunchAck } from '../backgroundTaskTracker.js';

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

  // Story 47.4 (AC4). This assertion is INVERTED from what it locked before:
  // the no-id call used to remove one arbitrary entry, which resolved a task
  // that was still running while the finished one stayed pending as a ghost —
  // wrong in both directions from a single call. If someone ever restores
  // "no id? drop one anyway", this goes red.
  it('trackTaskDone without id resolves NOTHING — an unidentifiable notification never picks a victim', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true });
    t.trackToolUse('toolu_2', { run_in_background: true });
    t.trackTaskDone(); // no id
    expect(t.pending).toBe(2);
    expect(t.hasPending('toolu_1')).toBe(true);
    expect(t.hasPending('toolu_2')).toBe(true);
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

  // Production 2026-09-24 (1sTFMaJw) / 2026-10-04 (TQqFa4PM): a subagent that
  // stopped with background work of its own resumed on its own — task_started
  // re-registered its ORIGINAL tool_use_id, but every later notice named only
  // the task (no <tool-use-id>), so the entry ghosted until the 30s grace expiry.
  it('a notice that names only the task resolves the entry task_started bound to it (resumed subagent)', () => {
    const t = new BackgroundTaskTracker();
    t.trackTaskStarted('toolu_agent', 'agent-aa39');
    expect(t.hasPending('toolu_agent')).toBe(true);

    t.trackTaskDone(undefined, 'agent-unknown'); // an unknown task id resolves nothing
    expect(t.hasPending('toolu_agent')).toBe(true);

    t.trackTaskDone(undefined, 'agent-aa39');
    expect(t.hasPending('toolu_agent')).toBe(false);
    expect(t.pending).toBe(0);

    // The resume re-registers the same ids; the mapping serves again.
    t.trackTaskStarted('toolu_agent', 'agent-aa39');
    t.trackTaskDone(undefined, 'agent-aa39');
    expect(t.pending).toBe(0);
  });

  it('the task-id route is closed when the notice carries its own tool_use_id (SendMessage re-engagement)', () => {
    const t = new BackgroundTaskTracker();
    t.trackTaskStarted('toolu_first', 'agent-x');
    t.trackTaskStarted('toolu_second', 'agent-x'); // same agent re-engaged under a new tool_use_id
    expect(t.pending).toBe(2);

    // A late notice for the FIRST engagement must not take the second down with it.
    t.trackTaskDone('toolu_first', 'agent-x');
    expect(t.hasPending('toolu_first')).toBe(false);
    expect(t.hasPending('toolu_second')).toBe(true);
  });

  // RU-01.1.2 v2 verify4 신규-C: a foreground shell that PRINTS an ack (cat of a note,
  // sed of a transcript line, grep -o of an ack line) is not a launch.
  it('takes only the calling tool\'s own ack, opening its result, as a launch', () => {
    expect(isBackgroundLaunchAck(BASH_ACK, 'Bash')).toBe(true);
    expect(isBackgroundLaunchAck(BASH_ACK, 'PowerShell')).toBe(true);
    expect(isBackgroundLaunchAck(AGENT_ACK, 'Agent')).toBe(true);
    expect(isBackgroundLaunchAck(AGENT_ACK, 'Task')).toBe(true);
    expect(isBackgroundLaunchAck(SENDMSG_RESUME_ACK, 'SendMessage')).toBe(true);
    // Another tool's ack
    expect(isBackgroundLaunchAck(AGENT_ACK, 'Bash')).toBe(false);
    expect(isBackgroundLaunchAck(BASH_ACK, 'Agent')).toBe(false);
    // An ack later in the first line (a printed JSONL record) or a non-capable tool
    expect(isBackgroundLaunchAck(`{"type":"user","content":"${BASH_ACK}"}`, 'Bash')).toBe(false);
    expect(isBackgroundLaunchAck(`  'Async agent launched successfully',`, 'Bash')).toBe(false);
    expect(isBackgroundLaunchAck(BASH_ACK, 'Read')).toBe(false);
    // Both engine-initiated moves
    expect(isBackgroundLaunchAck('Command did not complete within its 120s timeout and was moved to the background (ID: b1). Output…', 'Bash')).toBe(true);
    expect(isBackgroundLaunchAck('Command was moved to the background (ID: b2) so that a message that arrived while it was running can reach you', 'Bash')).toBe(true);
  });

  it('a structured shell result with no task id overrides an ack-shaped output', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_grep', { command: 'grep -o …' }, 'Bash');
    expect(t.trackToolResult('toolu_grep', BASH_ACK, { stdout: BASH_ACK, stderr: '' })).toBe(false);
    expect(t.pending).toBe(0);
    t.trackToolUse('toolu_bg', { command: 'sleep 9', run_in_background: true }, 'Bash');
    expect(t.trackToolResult('toolu_bg', BASH_ACK, { stdout: '', stderr: '', backgroundTaskId: 'b4gnq55d5' })).toBe(true);
    expect(t.hasPending('toolu_bg')).toBe(true);
  });

  // RU-01.1.2 v2 verify5 신규-D: behind an engine flag the shell tools wrap the ack
  // in a one-line task envelope — the ack sits mid-line, its path JSON-escaped.
  it('reads a shell ack out of the engine\'s task envelope — verdict, task id and output path', () => {
    const envelope = JSON.stringify({
      resultType: 'task',
      taskId: 'b4gnq55d5',
      status: 'working',
      statusMessage: `${BASH_ACK} When it finishes, its result is delivered to you automatically.`,
    });
    expect(isBackgroundLaunchAck(envelope, 'Bash')).toBe(true);
    expect(isBackgroundLaunchAck(envelope, 'PowerShell')).toBe(true);
    expect(isBackgroundLaunchAck(envelope)).toBe(true); // the SDK stream passes no tool name
    expect(parseBackgroundLaunchAck(envelope)).toEqual({ taskId: 'b4gnq55d5', outputPath: 'C:\\tmp\\x.output' });

    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_bg', { command: 'sleep 60', run_in_background: true }, 'Bash');
    expect(t.trackToolResult('toolu_bg', envelope, { stdout: '', stderr: '', backgroundTaskId: 'b4gnq55d5' })).toBe(true);
    expect(t.hasPending('toolu_bg')).toBe(true);

    // Not a launch: a finished task's envelope, another tool's, or a non-ack status line
    expect(isBackgroundLaunchAck(JSON.stringify({ resultType: 'task', taskId: 'b1', status: 'completed', statusMessage: BASH_ACK }), 'Bash')).toBe(false);
    expect(isBackgroundLaunchAck(envelope, 'Read')).toBe(false);
    expect(isBackgroundLaunchAck(JSON.stringify({ resultType: 'task', taskId: 'b1', status: 'working', statusMessage: `note: ${BASH_ACK}` }), 'Bash')).toBe(false);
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

describe('Story 47.3 (AC4): timeout auto-background is a launch, on BOTH engines', () => {
  // Verbatim from the bundled engine binary (verified 2026-08-14). The seconds
  // and the id are interpolated, which is why the marker is the tail fragment.
  const TIMEOUT_ACK =
    'Command did not complete within its 120s timeout and was moved to the background (ID: b4gnq55d5). ' +
    'Output is being written to: C:\\tmp\\x.output. You will be notified when it completes.';

  it('recognizes the auto-background ack (the CLI engine used to see nothing here)', () => {
    expect(isBackgroundLaunchAck(TIMEOUT_ACK)).toBe(true);

    const t = new BackgroundTaskTracker();
    // No request-side flag: the model asked for a FOREGROUND command and the
    // engine backgrounded it on its own after the timeout.
    t.trackToolUse('toolu_slow', { command: 'npm test' }, 'Bash');
    expect(t.pending).toBe(0);

    t.trackToolResult('toolu_slow', TIMEOUT_ACK);
    expect(t.pending).toBe(1);
    t.markMainEnded();
    expect(t.isWaiting).toBe(true);
  });

  it('rejects the wording when it is quoted mid-content instead of announced', () => {
    expect(
      isBackgroundLaunchAck('doc line one\nCommand did not complete within its 120s timeout and was moved to the background'),
    ).toBe(false);

    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_read', { file_path: 'backgroundTaskTracker.ts' }, 'Read');
    t.trackToolResult('toolu_read', TIMEOUT_ACK);
    expect(t.pending).toBe(0);
  });

  it('rejects the ack from a tool that cannot background', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_grep', { pattern: 'timeout' }, 'Grep');
    t.trackToolResult('toolu_grep', TIMEOUT_ACK);
    expect(t.pending).toBe(0);
  });

  it('does NOT claim the MCP-tool auto-background wording (deliberately out of scope)', () => {
    // Different word order — and mcp__* tool names are not background-capable on
    // the CLI path anyway, so the asymmetry is recorded, not silently "fixed".
    expect(
      isBackgroundLaunchAck(
        'MCP tool "mcp__x__y" is still running after 60s. It was moved to the background as task t1 and keeps running;',
      ),
    ).toBe(false);
  });
});

describe('Story 47.3 (AC5): a pending entry carries WHY it is pending', () => {
  it('records each of the four registration paths distinctly', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_flag', { run_in_background: true }, 'Bash');
    t.trackToolResult('toolu_ack', 'Cloud agent launched.\ntaskId: t1');
    t.trackTaskStarted('toolu_stream');
    t.trackToolUse('toolu_tail', { run_in_background: true }, 'PowerShell', 'jsonl-tail');

    const described = t.pendingDescriptions.join(' | ');
    expect(described).toContain('Bash:olu_flag(request-flag,');
    expect(described).toContain('olu_ack(result-ack,');
    expect(described).toContain('u_stream(task-started,');
    expect(described).toContain('PowerShell:olu_tail(jsonl-tail,');
  });

  it('drops a description as soon as its task resolves', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true }, 'Bash');
    t.trackToolUse('toolu_2', { run_in_background: true }, 'Bash');
    expect(t.pendingDescriptions).toHaveLength(2);

    t.trackTaskDone('toolu_1');
    expect(t.pendingDescriptions).toHaveLength(1);
    expect(t.pendingDescriptions[0]).toContain('olu_2');
  });

  it('keeps the FIRST reason when a later path re-registers the same id', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true }, 'Bash');
    t.trackTaskStarted('toolu_1');
    t.trackToolResult('toolu_1', 'Command running in background with ID: b1.');
    expect(t.pending).toBe(1);
    expect(t.pendingDescriptions[0]).toContain('(request-flag,');
  });

  it('leaves the gate-2 numeric contract untouched', () => {
    // 38.2/47.1 both stand on `pending` / `isWaiting` / `isFullyDone` meaning
    // exactly what they meant before the provenance map existed.
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true }, 'Bash');
    t.trackTaskStarted('toolu_1'); // same id twice ⇒ still one pending
    expect(t.pending).toBe(1);
    expect(t.isWaiting).toBe(false);
    t.markMainEnded();
    expect(t.isWaiting).toBe(true);
    expect(t.isFullyDone).toBe(false);
    t.trackTaskDone('toolu_1');
    expect(t.isFullyDone).toBe(true);
    expect([...t.pendingToolUseIds]).toEqual([]);
  });
});

describe('Story 47.3 (AC2): abandonPending — stop waiting for what we just condemned', () => {
  it('clears the ledger and reports what it dropped', () => {
    const states: Array<{ pending: number; waiting: boolean }> = [];
    const t = new BackgroundTaskTracker((s) => states.push({ ...s }));
    t.trackToolUse('toolu_1', { run_in_background: true }, 'Bash');
    t.trackTaskStarted('toolu_2');
    t.markMainEnded();
    expect(t.isWaiting).toBe(true);

    const dropped = t.abandonPending();
    expect(dropped).toHaveLength(2);
    expect(dropped.join(' ')).toContain('Bash:');
    expect(t.pending).toBe(0);
    // The wait gate must now say "nothing to wait for" — not "still waiting".
    expect(t.isWaiting).toBe(false);
    expect(t.isFullyDone).toBe(true);
    expect(states.at(-1)).toEqual({ pending: 0, waiting: false });
  });

  it('is a silent no-op when nothing is pending (no phantom notify, no phantom log)', () => {
    const states: Array<{ pending: number; waiting: boolean }> = [];
    const t = new BackgroundTaskTracker((s) => states.push({ ...s }));
    expect(t.abandonPending()).toEqual([]);
    expect(states).toEqual([]);
  });

  it('does not disturb mainResponseEnded (only the pending set is dropped)', () => {
    const t = new BackgroundTaskTracker();
    t.trackToolUse('toolu_1', { run_in_background: true }, 'Bash');
    t.abandonPending();
    expect(t.mainResponseEnded).toBe(false);
    // ...and a task registered AFTER the abandon is tracked normally: the
    // tracker is not poisoned, it was merely emptied.
    t.trackTaskStarted('toolu_3');
    expect(t.pending).toBe(1);
  });
});
