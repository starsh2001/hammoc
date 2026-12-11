/**
 * RU-01.1.2 v2 verdict regressions (Story 65.4) — #8 the gap between a delivered
 * completion notification and the engine's reply, #9 a last record past the window.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { readSessionTailState } from '../sessionTailState.js';
import { EngineResidencyRegistry } from '../../services/engineResidencyRegistry.js';
import type { ChatEngine } from '../../services/chatEngine.js';

/** The old bounded read's first window — fixtures larger than it pin the whole-transcript read. */
const TAIL_SCAN_BYTES = 1024 * 1024;

let dir: string;
let seq = 0;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tail-ru0112-'));
});

afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function judge(records: string[]) {
  const file = path.join(dir, `s${seq++}.jsonl`);
  await fs.writeFile(file, records.join('\n') + '\n', 'utf8');
  return await readSessionTailState(file);
}

const assistant = (blocks: unknown[], stopReason: string | null) =>
  JSON.stringify({ type: 'assistant', message: { content: blocks, stop_reason: stopReason } });
const user = (blocks: unknown[]) => JSON.stringify({ type: 'user', message: { content: blocks } });
const notif = '<task-notification><task-id>t-1</task-id><status>completed</status><summary>done</summary><tool-use-id>tu_bg</tool-use-id></task-notification>';
const launched = [
  assistant([{ type: 'tool_use', id: 'tu_bg', name: 'Bash', input: { command: 'sleep 600', run_in_background: true } }], 'tool_use'),
  user([{ type: 'tool_result', tool_use_id: 'tu_bg', content: [{ type: 'text', text: 'Command running in background with ID: bash_1' }] }]),
  assistant([{ type: 'text', text: 'started' }], 'end_turn'),
];

describe('#8 a delivered completion notification keeps the session generating until the reply', () => {
  it('is not settled between the notification and the first reply record', async () => {
    const state = await judge([...launched, user([{ type: 'text', text: notif }])]);
    expect(state?.settled).toBe(false);
    // The task itself is over — only the reply is outstanding.
    expect(state?.backgroundTasks).toEqual([]);
  });

  it('counts an attachment-carried notification as delivered too', async () => {
    const state = await judge([
      ...launched,
      JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', prompt: [{ type: 'text', text: notif }] } }),
    ]);
    expect(state?.settled).toBe(false);
  });

  it('settles once the reply ends its turn', async () => {
    const state = await judge([...launched, user([{ type: 'text', text: notif }]), assistant([{ type: 'text', text: 'ok' }], 'end_turn')]);
    expect(state?.settled).toBe(true);
  });

  it('does not count a queue-operation enqueue (it may never reach the engine)', async () => {
    const state = await judge([...launched, JSON.stringify({ type: 'queue-operation', content: notif })]);
    expect(state?.settled).toBe(true);
  });
});

describe('#9 a last record larger than the window still yields a verdict', () => {
  it('reads the oversized user record the model is answering as generating, not "cannot tell"', async () => {
    const huge = user([{ type: 'tool_result', tool_use_id: 'tu_read', content: [{ type: 'text', text: 'x'.repeat(TAIL_SCAN_BYTES + 4096) }] }]);
    const state = await judge([
      assistant([{ type: 'tool_use', id: 'tu_read', name: 'Read', input: {} }], 'tool_use'),
      huge,
    ]);
    expect(state).not.toBeNull();
    expect(state?.settled).toBe(false);
  });

  it('grows the window past several sizes when needed', async () => {
    const huge = user([{ type: 'text', text: 'y'.repeat(TAIL_SCAN_BYTES * 3) }]);
    const state = await judge([assistant([{ type: 'text', text: 'before' }], 'end_turn'), huge]);
    expect(state).not.toBeNull();
  });
});

describe('#3 the background ledger covers the whole transcript, not a tail window', () => {
  /** Finished turns that write `count` × 256KB after the launch. */
  const laterTurns = (count: number, from = 0): string[] => {
    const out: string[] = [];
    for (let i = from; i < from + count; i++) {
      out.push(
        assistant([{ type: 'tool_use', id: `tu_read_${i}`, name: 'Read', input: {} }], 'tool_use'),
        user([{ type: 'tool_result', tool_use_id: `tu_read_${i}`, content: [{ type: 'text', text: 'r'.repeat(256 * 1024) }] }]),
        assistant([{ type: 'text', text: `read ${i}` }], 'end_turn'),
      );
    }
    return out;
  };

  it('keeps a launch more than 1MB back in the list, and the session unsettled', async () => {
    const state = await judge([...launched, ...laterTurns(6)]);
    expect(state?.backgroundTasks.map((t) => t.toolUseId)).toEqual(['tu_bg']);
    expect(state!.backgroundTasks[0].command).toBe('sleep 600');
    expect(state?.settled).toBe(false);
  });

  it('keeps it across appended reads, and settles once the completion lands', async () => {
    const file = path.join(dir, `s${seq++}.jsonl`);
    await fs.writeFile(file, [...launched, ...laterTurns(2)].join('\n') + '\n', 'utf8');
    expect((await readSessionTailState(file))?.backgroundTasks).toHaveLength(1);

    await fs.appendFile(file, laterTurns(4, 2).join('\n') + '\n', 'utf8');
    const grown = await readSessionTailState(file);
    expect(grown?.backgroundTasks.map((t) => t.toolUseId)).toEqual(['tu_bg']);
    expect(grown?.settled).toBe(false);

    await fs.appendFile(file, [user([{ type: 'text', text: notif }]), assistant([{ type: 'text', text: 'done' }], 'end_turn')].join('\n') + '\n', 'utf8');
    const finished = await readSessionTailState(file);
    expect(finished?.backgroundTasks).toEqual([]);
    expect(finished?.settled).toBe(true);
  });
});

describe('verify2 신규-A a notice naming only the task ends its launch', () => {
  // The engine's boot-orphan summaries, verbatim in shape: no <tool-use-id>, one
  // notice for an agent, one notice naming several shells plus the scan marker.
  const agentOrphan =
    '<task-notification>\n<task-id>afe6ca8fdf4203dd1</task-id>\n<status>stopped</status>\n<summary>Background agent "audit" didn\'t finish before the previous session ended</summary>\n</task-notification>';
  const shellOrphans =
    '<task-notification>\n<task-id>bad4xkcs3</task-id>\n<task-id>b4iqq34on</task-id>\n<task-id>__orphan_summary__:shell</task-id>\n<status>stopped</status>\n<summary>2 background shell command tasks didn\'t finish before the previous session ended.</summary>\n</task-notification>';
  const shell = (id: string, taskId: string) => [
    assistant([{ type: 'tool_use', id, name: 'Bash', input: { command: `sleep ${taskId}`, run_in_background: true } }], 'tool_use'),
    user([{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `Command running in background with ID: ${taskId}. Output is being written to: C:\\tmp\\tasks\\${taskId}.output` }] }]),
  ];
  const agentLaunch = [
    assistant([{ type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'audit', prompt: 'p', run_in_background: true } }], 'tool_use'),
    user([{ type: 'tool_result', tool_use_id: 'tu_agent', content: [{ type: 'text', text: "Async agent launched successfully. (internal metadata)\nagentId: afe6ca8fdf4203dd1 (internal ID - do not mention to user. Use SendMessage with to: 'afe6ca8fdf4203dd1')\noutput_file: C:\\tmp\\tasks\\afe6ca8fdf4203dd1.output" }] }]),
  ];
  const resumed = (...notices: string[]) => [
    ...notices.map((n) => user([{ type: 'text', text: n }])),
    assistant([{ type: 'text', text: 'resumed' }], 'end_turn'),
  ];

  it('resolves an agent and several shells, and the session settles', async () => {
    const state = await judge([
      ...agentLaunch,
      ...shell('tu_sh1', 'bad4xkcs3'),
      ...shell('tu_sh2', 'b4iqq34on'),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      ...resumed(agentOrphan, shellOrphans),
    ]);
    expect(state?.backgroundTasks).toEqual([]);
    expect(state?.settled).toBe(true);
    // `stopped` is the engine's word, not the OS's — the shells go to the process re-check.
    expect(state?.declaredDoneLaunches.map((l) => l.toolUseId).sort()).toEqual(['tu_sh1', 'tu_sh2']);
  });

  it('reads the agent ack\'s agentId as its task id', async () => {
    const state = await judge([...agentLaunch, assistant([{ type: 'text', text: 'started' }], 'end_turn')]);
    expect(state?.backgroundTasks.map((t) => [t.toolUseId, t.taskId, t.outputPath])).toEqual([['tu_agent', 'afe6ca8fdf4203dd1', null]]);
  });

  it('leaves a launch the notice does not name pending', async () => {
    const state = await judge([
      ...shell('tu_sh1', 'bad4xkcs3'),
      ...shell('tu_other', 'zzz999'),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      ...resumed(shellOrphans),
    ]);
    expect(state?.backgroundTasks.map((t) => t.toolUseId)).toEqual(['tu_other']);
    expect(state?.settled).toBe(false);
  });

  it('binds no task id for a result that only quotes an ack', async () => {
    const state = await judge([
      assistant([{ type: 'tool_use', id: 'tu_read', name: 'Read', input: {} }], 'tool_use'),
      user([{ type: 'tool_result', tool_use_id: 'tu_read', content: [{ type: 'text', text: 'Command running in background with ID: bad4xkcs3.' }] }]),
      ...shell('tu_sh1', 'other1'),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
      ...resumed(shellOrphans),
    ]);
    expect(state?.backgroundTasks.map((t) => t.toolUseId)).toEqual(['tu_sh1']);
  });
});

describe('verify3 신규-B a successful TaskStop ends the launch it stopped', () => {
  // Real result shape: a JSON string; the engine writes no notification after a stop.
  const stopResult = (taskId: string, command: string) =>
    JSON.stringify({ message: `Successfully stopped task: ${taskId} (${command})`, task_id: taskId, task_type: 'local_bash', command });
  const shell = (id: string, taskId: string) => [
    assistant([{ type: 'tool_use', id, name: 'Bash', input: { command: `sleep ${taskId}`, run_in_background: true } }], 'tool_use'),
    user([{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: `Command running in background with ID: ${taskId}. Output is being written to: C:\\tmp\\tasks\\${taskId}.output` }] }]),
  ];
  const stop = (id: string, taskId: string, result: string) => [
    assistant([{ type: 'tool_use', id, name: 'TaskStop', input: { task_id: taskId } }], 'tool_use'),
    user([{ type: 'tool_result', tool_use_id: id, content: result }]),
  ];
  const done = assistant([{ type: 'text', text: 'stopped it' }], 'end_turn');

  it('resolves a stopped shell, settles, and sends it to the process re-check', async () => {
    const state = await judge([...shell('tu_sh', 'bajgi3zpn'), ...stop('tu_stop', 'bajgi3zpn', stopResult('bajgi3zpn', 'sleep bajgi3zpn')), done]);
    expect(state?.backgroundTasks).toEqual([]);
    expect(state?.settled).toBe(true);
    expect(state?.declaredDoneLaunches.map((l) => l.toolUseId)).toEqual(['tu_sh']);
  });

  it('resolves a stopped agent by its agentId', async () => {
    const state = await judge([
      assistant([{ type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'audit', prompt: 'p', run_in_background: true } }], 'tool_use'),
      user([{ type: 'tool_result', tool_use_id: 'tu_agent', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a1b2c3d4e5f6 (internal ID)' }] }]),
      ...stop('tu_stop', 'a1b2c3d4e5f6', JSON.stringify({ message: 'Successfully stopped task: a1b2c3d4e5f6 (audit)', task_id: 'a1b2c3d4e5f6', task_type: 'local_agent' })),
      done,
    ]);
    expect(state?.backgroundTasks).toEqual([]);
    expect(state?.settled).toBe(true);
  });

  it('leaves the launch pending when the stop failed', async () => {
    const state = await judge([
      ...shell('tu_sh', 'bajgi3zpn'),
      ...stop('tu_stop', 'bajgi3zpn', '<tool_use_error>Task bajgi3zpn is not running (status: completed)</tool_use_error>'),
      done,
    ]);
    expect(state?.backgroundTasks.map((t) => t.toolUseId)).toEqual(['tu_sh']);
    expect(state?.settled).toBe(false);
  });

  it('stops only the named task, and a quoted stop result stops nothing', async () => {
    const state = await judge([
      ...shell('tu_sh1', 'bajgi3zpn'),
      ...shell('tu_sh2', 'b4iqq34on'),
      assistant([{ type: 'tool_use', id: 'tu_read', name: 'Read', input: {} }], 'tool_use'),
      user([{ type: 'tool_result', tool_use_id: 'tu_read', content: stopResult('b4iqq34on', 'sleep b4iqq34on') }]),
      ...stop('tu_stop', 'bajgi3zpn', stopResult('bajgi3zpn', 'sleep bajgi3zpn')),
      done,
    ]);
    expect(state?.backgroundTasks.map((t) => t.toolUseId)).toEqual(['tu_sh2']);
    expect(state?.settled).toBe(false);
  });
});

describe('verify4 신규-C only the calling tool\'s own ack, opening its result, is a launch', () => {
  // A transcript user record as the engine writes it: the tool_result plus its structured result.
  const result = (id: string, text: string, toolUseResult?: unknown) =>
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, toolUseResult });
  const shellCall = (id: string, command: string, extra: Record<string, unknown> = {}) =>
    assistant([{ type: 'tool_use', id, name: 'Bash', input: { command, ...extra } }], 'tool_use');
  const done = assistant([{ type: 'text', text: 'here it is' }], 'end_turn');
  const agentAck = 'Async agent launched successfully. (This tool result is internal metadata.)\nagentId: af636f1d51e2206dc (internal ID - do not mention to user.)';
  const shellAck = (taskId: string) => `Command running in background with ID: ${taskId}. Output is being written to: C:\\tmp\\tasks\\${taskId}.output. You will be notified when it completes.`;

  it('a foreground shell printing a note that opens with an agent ack launches nothing', async () => {
    const state = await judge([
      shellCall('tu_cat', 'cat .claude/tmp/verify_result.md'),
      result('tu_cat', `${agentAck}\n\n## result\nall good`, { stdout: `${agentAck}\n\n## result\nall good`, stderr: '' }),
      done,
    ]);
    expect(state?.backgroundTasks).toEqual([]);
    expect(state?.settled).toBe(true);
  });

  it('a foreground shell printing a transcript line with a shell ack mid-line launches nothing', async () => {
    const line = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: shellAck('bq1') }] } });
    const state = await judge([shellCall('tu_sed', 'sed -n 5p s.jsonl'), result('tu_sed', line), done]);
    expect(state?.backgroundTasks).toEqual([]);
    expect(state?.settled).toBe(true);
  });

  it('a foreground shell whose output opens with a shell ack line (`grep -o`) launches nothing', async () => {
    const out = `${shellAck('bq2')}\n${shellAck('bq3')}`;
    const state = await judge([
      shellCall('tu_grep', 'grep -o "Command running in background with ID: .*" s.jsonl'),
      result('tu_grep', out, { stdout: out, stderr: '', interrupted: false }),
      done,
    ]);
    expect(state?.backgroundTasks).toEqual([]);
    expect(state?.settled).toBe(true);
  });

  it('a real shell launch is still a launch — with or without the structured result', async () => {
    const state = await judge([
      shellCall('tu_bg', 'sleep 600', { run_in_background: true }),
      result('tu_bg', shellAck('bq4'), { stdout: '', stderr: '', backgroundTaskId: 'bq4' }),
      shellCall('tu_old', 'sleep 601', { run_in_background: true }),
      result('tu_old', shellAck('bq5')),
      done,
    ]);
    expect(state?.backgroundTasks.map((t) => [t.toolUseId, t.taskId])).toEqual([['tu_bg', 'bq4'], ['tu_old', 'bq5']]);
    expect(state?.settled).toBe(false);
  });

  it('the engine moving a foreground shell aside is a launch, in both of its wordings', async () => {
    const timedOut = 'Command did not complete within its 120s timeout and was moved to the background (ID: bq6). Output is being written to: C:\\tmp\\tasks\\bq6.output.';
    const forMessage = 'Command was moved to the background (ID: bq7) so that a message that arrived while it was running can reach you; it was not interrupted. Output is being written to: C:\\tmp\\tasks\\bq7.output.';
    const state = await judge([
      shellCall('tu_to', 'npm test'),
      result('tu_to', timedOut, { stdout: '', stderr: '', backgroundTaskId: 'bq6', timedOutAfterMs: 120000 }),
      shellCall('tu_msg', 'npm run build'),
      result('tu_msg', forMessage, { stdout: '', stderr: '', backgroundTaskId: 'bq7', backgroundedToDeliverMessage: true }),
      done,
    ]);
    expect(state?.backgroundTasks.map((t) => [t.toolUseId, t.taskId])).toEqual([['tu_to', 'bq6'], ['tu_msg', 'bq7']]);
  });
});

describe('verify5 신규-D a shell launch the engine wraps in a task envelope is still a launch', () => {
  it('keeps the session busy and reads the task id and the real output path out of the envelope', async () => {
    const outputPath = 'C:\\Users\\me\\AppData\\Local\\Temp\\claude\\p\\s\\tasks\\bq8.output';
    const envelope = JSON.stringify({
      resultType: 'task',
      taskId: 'bq8',
      status: 'working',
      statusMessage: `Command running in background with ID: bq8. Output is being written to: ${outputPath}. When it finishes, its result is delivered to you automatically.`,
    });
    const state = await judge([
      assistant([{ type: 'tool_use', id: 'tu_env', name: 'Bash', input: { command: 'sleep 600', run_in_background: true } }], 'tool_use'),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu_env', content: envelope }] },
        toolUseResult: { stdout: '', stderr: '', backgroundTaskId: 'bq8' },
      }),
      assistant([{ type: 'text', text: 'started' }], 'end_turn'),
    ]);
    expect(state?.settled).toBe(false);
    expect(state?.backgroundTasks.map((t) => [t.toolUseId, t.taskId, t.outputPath])).toEqual([['tu_env', 'bq8', outputPath]]);
  });
});

describe('verify7 #12 · 신규-A a turn that ended by stop or by an API error is over', () => {
  const asked = user([{ type: 'text', text: 'run the build' }]);
  const call = assistant([{ type: 'tool_use', id: 'tu_build', name: 'Bash', input: { command: 'npm run build' } }], 'tool_use');
  const refused = user([{ type: 'tool_result', tool_use_id: 'tu_build', is_error: true, content: "The user doesn't want to proceed with this tool use." }]);
  const marker = (text: string) => user([{ type: 'text', text }]);
  const limit = JSON.stringify({
    type: 'assistant',
    isApiErrorMessage: true,
    message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit · resets 5pm" }], stop_reason: 'stop_sequence' },
  });
  const limitUnflagged = JSON.stringify({
    type: 'assistant',
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 529 overloaded' }], stop_reason: 'stop_sequence' },
  });
  /** Reproduction table B — a reply cut off mid-write, then the stop marker. */
  const stoppedMidReply = [asked, assistant([{ type: 'text', text: 'Let me' }], null), marker('[Request interrupted by user]')];
  /** Reproduction table C — a tool refused by the stop, then the tool-use marker. */
  const stoppedInTool = [asked, call, refused, marker('[Request interrupted by user for tool use]')];

  it('settles a turn stopped mid-reply (B) and one stopped inside a tool (C)', async () => {
    expect((await judge(stoppedMidReply))?.settled).toBe(true);
    expect((await judge(stoppedInTool))?.settled).toBe(true);
  });

  it('keeps a stop before the new turn wrote anything settled (D)', async () => {
    const state = await judge([assistant([{ type: 'text', text: 'done' }], 'end_turn'), asked, marker('[Request interrupted by user]')]);
    expect(state?.settled).toBe(true);
  });

  it('settles a turn whose last record is the synthetic API-error answer (E), flagged or not', async () => {
    expect((await judge([asked, limit]))?.settled).toBe(true);
    expect((await judge([asked, limitUnflagged]))?.settled).toBe(true);
    // The error can land after an unanswered call — the turn is over all the same.
    expect((await judge([asked, call, limit]))?.settled).toBe(true);
  });

  it('keeps the session busy when a background task launched before the stop or the error is still out', async () => {
    const state = await judge([...launched.slice(0, 2), marker('[Request interrupted by user]')]);
    expect(state?.settled).toBe(false);
    expect(state?.backgroundTasks.map((t) => t.toolUseId)).toEqual(['tu_bg']);
    expect((await judge([...launched.slice(0, 2), limit]))?.settled).toBe(false);
  });

  it('reads the session as generating again once a new assistant record follows the marker', async () => {
    const state = await judge([...stoppedInTool, assistant([{ type: 'tool_use', id: 'tu_next', name: 'Read', input: {} }], 'tool_use')]);
    expect(state?.settled).toBe(false);
  });

  it('does not take a prompt that only quotes the marker for a stop (strict match)', async () => {
    const quoting = marker('Why did I see "[Request interrupted by user]" earlier?');
    expect((await judge([asked, call, quoting]))?.settled).toBe(false);
    expect((await judge([asked, assistant([{ type: 'text', text: 'Let me' }], null), quoting]))?.settled).toBe(false);
  });

  it('lets the registry recycle the stopped or rate-limited engine and count it idle', async () => {
    const files = new Map<string, string>();
    for (const [id, records] of [['stopped', stoppedInTool], ['limited', [asked, limit]], ['working', [asked, call]]] as const) {
      const file = path.join(dir, `reg-${id}.jsonl`);
      await fs.writeFile(file, records.join('\n') + '\n', 'utf8');
      files.set(id, file);
    }
    const engine = () => {
      let live = true;
      return { close: vi.fn(async () => { live = false; }), setResident: vi.fn(), isLive: () => live } as unknown as ChatEngine;
    };
    const registry = async () => {
      const reg = new EngineResidencyRegistry(
        () => ({ idleTimeoutMs: 0, maxEngines: 0, silenceCapMs: 120 * 60_000 }),
        () => Date.now(),
        () => false,
        (_slug, sessionId) => readSessionTailState(files.get(sessionId)!),
        () => false,
      );
      for (const id of files.keys()) await reg.register(id, engine(), 'sdk', 'D--repo-proj');
      return reg;
    };

    // A relocation right after the stop moves the project instead of refusing on active turns.
    const moving = await registry();
    expect(await moving.liveCount()).toEqual({ total: 3, busy: 1 });
    const moved = await moving.recycleIdleForProjects(['D--repo-proj'], 'relocation');
    expect(moved.recycled.sort()).toEqual(['limited', 'stopped']);
    expect(moved.skipped).toEqual(['working']);

    // An account switch reaches the rate-limited session: its old-account engine is recycled,
    // and the next send there is not told the session is still generating.
    const switching = await registry();
    expect(await switching.isGenerating('limited')).toBe(false);
    switching.markCredentialChanged();
    const switched = await switching.recycleIdle('credential-change');
    expect(switched.recycled.sort()).toEqual(['limited', 'stopped']);
    expect(switched.skipped).toEqual(['working']);
  });
});
