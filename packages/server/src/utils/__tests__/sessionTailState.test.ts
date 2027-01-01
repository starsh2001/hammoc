import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { readSessionTailState } from '../sessionTailState.js';
import { claudeTranscriptCache } from '../../services/claudeTranscriptCache.js';

/** The old bounded read's first window — fixtures larger than it pin the whole-transcript read. */
const TAIL_SCAN_BYTES = 1024 * 1024;

// Story BS-20 (Task 1): the record-level verdict behind the residency registry's second
// busy axis. Fixtures are literal JSONL so the traversal is pinned against the transcript
// shapes it will actually meet, not against a mock of them.
describe('readSessionTailState (Story BS-20)', () => {
  let dir: string;
  let seq = 0;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-state-'));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Write `records` (already JSON lines) to a fresh transcript and judge it. */
  async function judge(records: string[]): ReturnType<typeof readSessionTailState> {
    const file = path.join(dir, `s${seq++}.jsonl`);
    await fs.writeFile(file, records.join('\n') + '\n', 'utf8');
    return await readSessionTailState(file);
  }

  const assistant = (blocks: unknown[], stopReason: string | null, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'assistant', message: { content: blocks, stop_reason: stopReason }, ...extra });
  const user = (blocks: unknown[], extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'user', message: { content: blocks }, ...extra });
  const toolUse = (id: string, name = 'Read', input: unknown = {}) => ({ type: 'tool_use', id, name, input });
  const toolResult = (id: string, text = 'ok') => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] });
  const notification = (toolUseId: string, status = 'completed') =>
    user([{ type: 'text', text: `<task-notification><task-id>t-1</task-id><status>${status}</status><summary>done</summary><tool-use-id>${toolUseId}</tool-use-id></task-notification>` }]);

  it('Story 66.2: reads as a probe — named, so it never pushes a conversation\'s view out of the cache', async () => {
    const reads = vi.spyOn(claudeTranscriptCache, 'getRecords');
    try {
      expect((await judge([assistant([{ type: 'text', text: 'done' }], 'end_turn')]))?.settled).toBe(true);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls[0][2]).toEqual({ purpose: 'probe', reader: 'tail' });
    } finally {
      reads.mockRestore();
    }
  });

  it('calls a finished turn settled (end_turn, nothing outstanding)', async () => {
    const state = await judge([
      assistant([toolUse('tu_1')], 'tool_use'),
      user([toolResult('tu_1')]),
      assistant([{ type: 'text', text: 'done' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
    expect(state?.lastWriteMs).toBeGreaterThan(0);
  });

  it('calls a turn with an unanswered tool call unsettled, whatever the stop_reason says', async () => {
    // The 2026-07-13 shape: the engine reached a stop but a tool is still out. The old
    // mtime axis saw only "nothing written lately" here and reclaimed the engine.
    const state = await judge([
      assistant([{ type: 'text', text: 'building' }], 'end_turn'),
      assistant([toolUse('tu_slow', 'Bash')], 'tool_use'),
    ]);
    expect(state?.settled).toBe(false);
  });

  it('treats a non-end_turn stop, an absent one, and an unknown one alike: unsettled', async () => {
    expect((await judge([assistant([toolUse('tu_1')], 'tool_use')]))?.settled).toBe(false);
    expect((await judge([assistant([{ type: 'text', text: 'cut' }], 'max_tokens')]))?.settled).toBe(false);
    expect((await judge([assistant([{ type: 'text', text: 'x' }], null)]))?.settled).toBe(false);
    // A value the SDK has not shipped yet. Reading it as "over" is the failure that kills
    // a live generation, so the allow-list names the one terminal value and nothing else.
    expect((await judge([assistant([{ type: 'text', text: 'x' }], 'some_future_reason')]))?.settled).toBe(false);
  });

  it('keeps a background task unsettled until its completion notification arrives', async () => {
    // The launch ack, not the request flag, is what makes a call a background task — and
    // the ack resolves the tool call while the TASK stays outstanding. Both ledgers are
    // needed: this turn has no unanswered tool call and still is not over.
    const launched = [
      assistant([toolUse('tu_bg', 'Bash', { command: 'sleep 600', run_in_background: true })], 'tool_use'),
      user([toolResult('tu_bg', 'Command running in background with ID: bash_1')]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
    ];
    expect((await judge(launched))?.settled).toBe(false);
    // The engine answers the notification; once that reply ends its turn, it settled.
    expect((await judge([...launched, notification('tu_bg'), assistant([{ type: 'text', text: 'it finished' }], 'end_turn')]))?.settled).toBe(true);
  });

  it('does not let a progress notification (no <status>) resolve anything', async () => {
    const state = await judge([
      assistant([toolUse('tu_bg', 'Bash', { command: 'x', run_in_background: true })], 'tool_use'),
      user([toolResult('tu_bg', 'Command running in background with ID: bash_1')]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      user([{ type: 'text', text: '<task-notification><task-id>t-1</task-id><event>progress</event><summary>50%</summary><tool-use-id>tu_bg</tool-use-id></task-notification>' }]),
    ]);
    expect(state?.settled).toBe(false);
  });

  it('reads a notification carried by a queue-operation record too', async () => {
    const state = await judge([
      assistant([toolUse('tu_bg', 'Agent', { run_in_background: true })], 'tool_use'),
      user([toolResult('tu_bg', 'Async agent launched successfully')]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      JSON.stringify({
        type: 'queue-operation',
        content: '<task-notification><task-id>t-1</task-id><status>completed</status><summary>done</summary><tool-use-id>tu_bg</tool-use-id></task-notification>',
      }),
    ]);
    expect(state?.settled).toBe(true);
  });

  it('ignores sidechain records for the verdict but still counts them as records', async () => {
    // A subagent's own transcript lines must not decide the parent turn's state. They are
    // not nothing, though: if they are ALL the window holds, the parent is waiting on that
    // subagent, which is the opposite of settled.
    const withSidechainEnd = await judge([
      assistant([toolUse('tu_1')], 'tool_use'),
      assistant([{ type: 'text', text: 'subagent finished' }], 'end_turn', { isSidechain: true }),
      user([toolResult('tu_1')], { isSidechain: true }),
    ]);
    expect(withSidechainEnd?.settled).toBe(false);

    const onlySidechain = await judge([
      assistant([{ type: 'text', text: 'working' }], 'end_turn', { isSidechain: true }),
    ]);
    expect(onlySidechain).not.toBeNull();
    expect(onlySidechain?.settled).toBe(false);
  });

  it('cannot judge a missing or empty transcript (null → the registry reads it as not busy)', async () => {
    expect(await readSessionTailState(path.join(dir, 'no-such-file.jsonl'))).toBeNull();
    const empty = path.join(dir, 'empty.jsonl');
    await fs.writeFile(empty, '', 'utf8');
    expect(await readSessionTailState(empty)).toBeNull();
  });

  it('drops the truncated first line of a bounded read instead of misreading it', async () => {
    // The window opens mid-record on any transcript larger than it. That fragment is not
    // a record; the verdict must come from the intact ones behind it.
    const file = path.join(dir, 'big.jsonl');
    const filler = assistant([{ type: 'text', text: 'x'.repeat(4096) }], 'tool_use');
    const lines: string[] = [];
    let bytes = 0;
    while (bytes < TAIL_SCAN_BYTES + 64 * 1024) {
      lines.push(filler);
      bytes += filler.length + 1;
    }
    lines.push(assistant([{ type: 'text', text: 'done' }], 'end_turn'));
    await fs.writeFile(file, lines.join('\n') + '\n', 'utf8');

    const state = await readSessionTailState(file);
    expect(state?.settled).toBe(true);
  });

  it('reads a record larger than the window instead of giving up on it', async () => {
    const file = path.join(dir, 'one-huge-record.jsonl');
    await fs.writeFile(file, assistant([{ type: 'text', text: 'x'.repeat(TAIL_SCAN_BYTES + 4096) }], 'end_turn') + '\n', 'utf8');
    // Only the tail of one enormous record fits the first window; the read grows until
    // the record is whole, so the verdict comes from it rather than from "cannot tell".
    expect((await readSessionTailState(file))?.settled).toBe(true);
  });

  it('survives mid-write junk without losing the records around it', async () => {
    const state = await judge([
      assistant([toolUse('tu_1')], 'tool_use'),
      '{"type":"assistant","message":{"content":[{"type":"te',
      user([toolResult('tu_1')]),
      assistant([{ type: 'text', text: 'ok' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
  });

  it('resolves a tool_result whose call fell outside the window without inventing work', async () => {
    // Window-edge asymmetry: a result with no visible call deletes an id that was never
    // added, which is harmless. The reverse edge — a call in frame whose result is not —
    // reads as outstanding, i.e. errs toward busy, which the silence cap bounds. (It is
    // NOT safe to argue this from "a result always follows its call toward the end of the
    // file": real transcripts carry the result LINE ahead of its call.)
    const state = await judge([
      user([toolResult('tu_from_before')]),
      assistant([{ type: 'text', text: 'ok' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
  });

  it('reads a queued-command attachment whose prompt is a block array instead of throwing', async () => {
    // REL-001, verbatim from a real transcript: `attachment.prompt` carries an ARRAY of
    // content blocks, not the string its type declared. The array used to reach the
    // notification parser and die on `.trim()`, and the reader's promise of "null when it
    // cannot judge" made every call site skip a guard — worst of them the switch guard,
    // counted from an Express handler that forwards no rejection, so the switch request
    // never answered at all. 16 of this machine's 2335 transcripts hold this record today.
    const state = await judge([
      assistant([{ type: 'text', text: 'ok' }], 'end_turn'),
      JSON.stringify({
        type: 'attachment',
        isSidechain: false,
        attachment: {
          type: 'queued_command',
          prompt: [{ type: 'text', text: '*doc-out docs/architecture.md' }],
          commandMode: 'prompt',
        },
      }),
    ]);
    expect(state?.settled).toBe(true);
  });

  it('extracts a notification carried as a block array rather than merely surviving it', async () => {
    // The fix routes every text-bearing field through the poller's own blockText, so this
    // shape is READ, not just made harmless. Skipping non-strings instead would leave the
    // background task outstanding forever and the engine unsettled until the silence cap.
    const notif = '<task-notification><task-id>t-1</task-id><status>completed</status><summary>done</summary><tool-use-id>tu_bg</tool-use-id></task-notification>';
    const state = await judge([
      assistant([toolUse('tu_bg', 'Bash', { command: 'sleep 600', run_in_background: true })], 'tool_use'),
      user([toolResult('tu_bg', 'Command running in background with ID: bash_1')]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      JSON.stringify({ type: 'attachment', attachment: { prompt: [{ type: 'text', text: notif }] } }),
      assistant([{ type: 'text', text: 'it finished' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
  });

  it('retires a tool call abandoned by an earlier turn at the next end_turn', async () => {
    // REL-002. A turn cannot REACH end_turn with one of its own calls unanswered — the
    // model closes a turn only after every result is fed back — so a call still open when
    // a turn closes belongs to a turn that is already over: an AskUserQuestion nobody
    // answered, a tool interrupted with Escape, a rewound branch. Carrying it forward held
    // a session in ACTIVE use busy forever (its silence clock never runs out, so the cap
    // could not retire it either), which is the false busy AC11 exists to remove.
    // The live case is unaffected and stays pinned above: a turn still open has `tool_use`
    // as its last stop, so nothing retires.
    const state = await judge([
      assistant([toolUse('tu_abandoned', 'AskUserQuestion')], 'tool_use'),
      assistant([{ type: 'text', text: 'moving on' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
  });

  it('reports the transcript mtime as the silence clock origin', async () => {
    const before = Date.now();
    const state = await judge([assistant([{ type: 'text', text: 'x' }], 'end_turn')]);
    expect(state?.lastWriteMs).toBeGreaterThanOrEqual(before - 2_000);
    expect(state?.lastWriteMs).toBeLessThanOrEqual(Date.now() + 2_000);
  });
});

// ISSUE-134: the same traversal, publishing WHICH tasks are outstanding rather than only
// that some are. `settled === false` and a non-empty list are the same fact, so the tests
// below pin them together — a list that disagrees with the boolean is the bug.
describe('readSessionTailState — surviving background tasks (ISSUE-134)', () => {
  let dir: string;
  let seq = 0;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-bg-'));
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function judge(records: string[]) {
    const file = path.join(dir, `s${seq++}.jsonl`);
    await fs.writeFile(file, records.join('\n') + '\n', 'utf8');
    return await readSessionTailState(file);
  }

  const assistant = (blocks: unknown[], stopReason: string | null, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: 'assistant', message: { content: blocks, stop_reason: stopReason }, ...extra });
  const user = (blocks: unknown[]) => JSON.stringify({ type: 'user', message: { content: blocks } });
  const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
  const toolResult = (id: string, text: string) => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] });

  const ACK =
    'Command running in background with ID: b1qdm1quj. Output is being written to: ' +
    // A real ack carries a Windows path with backslashes — the extraction must not choke
    // on them, and must stop at the `.output` rather than swallowing the trailing prose.
    'C:\\Temp\\claude\\D--repo-hammoc\\sess\\tasks\\b1qdm1quj.output. You will be notified when it completes.';

  it('reports the launch with its ack-derived task id and output path', async () => {
    const state = await judge([
      assistant([toolUse('tu_bg', 'Bash', { command: 'npm test -- --run', description: 'Run the suite', run_in_background: true })], 'tool_use', {
        timestamp: '2026-09-16T01:02:03.000Z',
      }),
      user([toolResult('tu_bg', ACK)]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(false);
    expect(state?.backgroundTasks).toHaveLength(1);
    const task = state!.backgroundTasks[0];
    expect(task.toolUseId).toBe('tu_bg');
    expect(task.toolName).toBe('Bash');
    // The author's summary is what a human reads; the shell text is what a process
    // table can be searched for. Both are kept because they answer different questions.
    expect(task.description).toBe('Run the suite');
    expect(task.command).toBe('npm test -- --run');
    expect(task.taskId).toBe('b1qdm1quj');
    expect(task.outputPath).toBe('C:\\Temp\\claude\\D--repo-hammoc\\sess\\tasks\\b1qdm1quj.output');
    expect(task.launchedAt).toBe(Date.parse('2026-09-16T01:02:03.000Z'));
  });

  it('drops a task once its completion notification lands — the list tracks `settled`', async () => {
    const notif =
      '<task-notification><task-id>b1qdm1quj</task-id><status>completed</status>' +
      '<summary>done</summary><tool-use-id>tu_bg</tool-use-id></task-notification>';
    const state = await judge([
      assistant([toolUse('tu_bg', 'Bash', { command: 'sleep 600' })], 'tool_use'),
      user([toolResult('tu_bg', ACK)]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      user([{ type: 'text', text: notif }]),
      assistant([{ type: 'text', text: 'it finished' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
    expect(state?.backgroundTasks).toEqual([]);
  });

  it('lists a launch a non-completed notification declared over, for the process re-check (declaredDoneLaunches)', async () => {
    // The resume-time shape: the engine that reopened the session has no completion
    // record for the launch and declares it `stopped` without looking at the OS. The
    // list still SETTLES on that word — but publishes the launch so the survival view
    // can contradict it from the process table.
    const stopped =
      '<task-notification><task-id>b1qdm1quj</task-id><status>stopped</status>' +
      '<summary>No completion record was found for this background shell command from the previous session.</summary>' +
      '<tool-use-id>tu_bg</tool-use-id></task-notification>';
    const state = await judge([
      assistant([toolUse('tu_bg', 'Bash', { command: 'sleep 600' })], 'tool_use'),
      user([toolResult('tu_bg', ACK)]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      user([{ type: 'text', text: stopped }]),
      assistant([{ type: 'text', text: 'noted' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
    expect(state?.backgroundTasks).toEqual([]);
    expect(state?.declaredDoneLaunches.map((l) => [l.toolUseId, l.command, l.taskId])).toEqual([['tu_bg', 'sleep 600', 'b1qdm1quj']]);
  });

  it('does not list a completed launch, nor a declared-done AGENT (nothing to re-check), in declaredDoneLaunches', async () => {
    const notif = (status: string, id: string) =>
      `<task-notification><task-id>x</task-id><status>${status}</status><summary>s</summary><tool-use-id>${id}</tool-use-id></task-notification>`;
    const state = await judge([
      assistant([toolUse('tu_bg', 'Bash', { command: 'sleep 600' }), toolUse('tu_agent', 'Agent', { prompt: 'do it' })], 'tool_use'),
      user([toolResult('tu_bg', ACK), toolResult('tu_agent', 'Async agent launched successfully')]),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      user([{ type: 'text', text: notif('completed', 'tu_bg') }]),
      user([{ type: 'text', text: notif('failed', 'tu_agent') }]),
      assistant([{ type: 'text', text: 'noted' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
    expect(state?.declaredDoneLaunches).toEqual([]);
  });

  it('does not attribute an output path from a result that merely QUOTES the ack text', async () => {
    // A Read over this very test file is a real shape. The tracker already refuses to
    // register such a result; the path extraction must refuse it for the same reason,
    // otherwise a grep result paints a file path onto an unrelated call.
    const state = await judge([
      assistant([toolUse('tu_read', 'Read', { file_path: '/x' })], 'tool_use'),
      user([toolResult('tu_read', `here is the file:\n${ACK}`)]),
      assistant([{ type: 'text', text: 'read it' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(true);
    expect(state?.backgroundTasks).toEqual([]);
  });

  it('keeps a row for a pending id whose launch record fell outside the window', async () => {
    // The request-side flag registers the id; if the describing `tool_use` were required
    // the row would silently vanish, which is exactly the invisibility being fixed.
    const state = await judge([
      assistant([toolUse('tu_agent', 'Agent', { prompt: 'go verify things', run_in_background: true })], 'tool_use'),
      assistant([{ type: 'text', text: 'launched' }], 'end_turn'),
    ]);
    expect(state?.backgroundTasks).toHaveLength(1);
    expect(state!.backgroundTasks[0].description).toBe('go verify things');
    // An agent owns no shell text and no output file — both stay null rather than guessed.
    expect(state!.backgroundTasks[0].command).toBeNull();
    expect(state!.backgroundTasks[0].outputPath).toBeNull();
  });

  it('returns an empty list for a settled session', async () => {
    const state = await judge([assistant([{ type: 'text', text: 'hi' }], 'end_turn')]);
    expect(state?.backgroundTasks).toEqual([]);
  });
});
