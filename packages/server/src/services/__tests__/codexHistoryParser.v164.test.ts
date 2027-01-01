/**
 * Codex 0.164.0 rollout dialect restores the way the live stream showed it
 * (RU-08 v2 #23 · #24 · verify14 신규-A · #25). Record shapes from real 0.164.0
 * rollouts (2026-11-04 survey, read-only) and the G-1 isolated runs.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  createCodexParseAccumulator,
  createCodexParseState,
  parseCodexRolloutChunk,
  rolloutContainsConversationText,
  type CodexImageContext,
} from '../codexHistoryParser.js';
import { buildThumbnailFilename, getImageDir } from '../../utils/imageUtils.js';

const timestamp = '2026-11-04T00:00:00Z';
const SID = 'thread-v164';
const item = (payload: Record<string, unknown>) => ({ type: 'response_item', timestamp, payload });
const event = (payload: Record<string, unknown>) => ({ type: 'event_msg', timestamp, payload });
const completed = (it: Record<string, unknown>) => event({ type: 'item_completed', item: it });
const user = (text: string, role = 'user') => item({ type: 'message', role, content: [{ type: 'input_text', text }] });
const assistant = (text: string) => item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const harness = (callId: string, program: string) => item({ type: 'custom_tool_call', name: 'exec', call_id: callId, input: program });
const harnessOutput = (callId: string, blocks: unknown[]) => item({ type: 'custom_tool_call_output', call_id: callId, output: blocks });
const call = (callId: string, name: string, args: unknown, namespace?: string) =>
  item({ type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args), ...(namespace ? { namespace } : {}) });
const callOutput = (callId: string, output: unknown) => item({ type: 'function_call_output', call_id: callId, output });

function parse(records: unknown[], imageContext?: CodexImageContext) {
  const acc = createCodexParseAccumulator();
  parseCodexRolloutChunk(records.map((r) => JSON.stringify(r)), createCodexParseState(), acc, SID, imageContext);
  return acc.messages;
}
const tools = (records: unknown[]) => parse(records).filter((m) => m.type === 'tool_use');

const STOP_ROW_USER = '<turn_aborted>\nThe user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>';
const STOP_ROW_DEVELOPER = '<turn_aborted>\nThe previous turn was interrupted on purpose. Any running unified exec processes may still be running in the background.\n</turn_aborted>';

describe('the stop row is no one\'s message (RU-08 v2 #23)', () => {
  it('a user-role stop row with no prompt event is not a bubble; the turns around it keep their order', () => {
    const messages = parse([
      user('first prompt'), assistant('partial'), user(STOP_ROW_USER),
      event({ type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' }),
      user('next prompt'), assistant('done'),
    ]);
    // The stop itself is the stop card the `turn_aborted` event restores (RU-03.1 v2 #31).
    expect(messages.map((m) => [m.type, m.content])).toEqual([
      ['user', 'first prompt'], ['assistant', 'partial'], ['system', 'Response was interrupted.'], ['user', 'next prompt'], ['assistant', 'done'],
    ]);
  });

  it('the 0.164.0 ChatGPT-login shape (developer role) stays out too', () => {
    expect(parse([user('p'), user(STOP_ROW_DEVELOPER, 'developer')]).map((m) => m.content)).toEqual(['p']);
  });
});

describe('a person\'s stop restores the stop card (RU-03.1 v2 #31)', () => {
  const aborted = (reason: string) => event({ type: 'turn_aborted', turn_id: 't1', reason });
  const shape = (records: unknown[]) => parse(records).map((m) => (m.subtype === 'abort' ? 'STOP' : `${m.type}:${m.content}`));

  it('user-role and developer-role stop rows: one card each, at the stop, no stop-row bubble', () => {
    expect(shape([user('p'), assistant('partial'), user(STOP_ROW_USER), aborted('interrupted')]))
      .toEqual(['user:p', 'assistant:partial', 'STOP']);
    expect(shape([user('p'), assistant('partial'), user(STOP_ROW_DEVELOPER, 'developer'), aborted('interrupted')]))
      .toEqual(['user:p', 'assistant:partial', 'STOP']);
  });

  it('the card is the restore\'s own (neutral wording, marked as from the record)', () => {
    const card = parse([user('p'), aborted('interrupted')]).find((m) => m.subtype === 'abort');
    expect(card).toMatchObject({ type: 'system', content: 'Response was interrupted.', abortFromTranscript: true });
  });

  it('a turn superseded by the next (`replaced`) is not a person\'s stop — no card', () => {
    expect(shape([user('p'), assistant('partial'), aborted('replaced'), user('q')])).toEqual(['user:p', 'assistant:partial', 'user:q']);
  });

  it('a tail-window parse gives the card the same id as a whole-file parse', () => {
    const records = [user('p'), assistant('partial'), aborted('interrupted'), user('q')]
      .map((r, i) => ({ ...r, ordinal: i }));
    const whole = parse(records).find((m) => m.subtype === 'abort')!.id;
    const tail = parse(records.slice(2)).find((m) => m.subtype === 'abort')!.id;
    expect(tail).toBe(whole);
  });

  it('the same text confirmed by a prompt event is a real prompt and stays', () => {
    const messages = parse([user(STOP_ROW_USER), event({ type: 'user_message', message: STOP_ROW_USER })]);
    expect(messages.map((m) => m.content)).toEqual([STOP_ROW_USER]);
  });

  it('content search does not find the stop row', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-stoprow-search-'));
    try {
      const rollout = path.join(dir, 'rollout.jsonl');
      writeFileSync(rollout, [user('hello'), user(STOP_ROW_USER)].map((r) => JSON.stringify(r)).join('\n') + '\n');
      await expect(rolloutContainsConversationText(rollout, 'interrupted the previous turn')).resolves.toBe(false);
      await expect(rolloutContainsConversationText(rollout, 'hello')).resolves.toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a mid-session context update is no one\'s message (RU-08 v2 verify19 신규-B · #30)', () => {
  const FULL_CONTEXT = '<environment_context>\n  <cwd>D:\\work</cwd>\n  <shell>powershell</shell>\n  <current_date>2026-11-17</current_date>\n</environment_context>';
  // After a sandbox-policy change Codex records only what changed — no <cwd>.
  const CONTEXT_UPDATE = '<environment_context>\n  <current_date>2026-11-17</current_date>\n  <permission_profile type="disabled"></permission_profile>\n</environment_context>';
  const prompt = (text: string) => event({ type: 'user_message', message: text });

  it('the cwd-less update between two prompts is not a bubble', () => {
    const messages = parse([
      user(FULL_CONTEXT), user('first'), prompt('first'), assistant('a1'),
      user(CONTEXT_UPDATE), user('second'), prompt('second'), assistant('a2'),
    ]);
    expect(messages.filter((m) => m.type === 'user').map((m) => m.content)).toEqual(['first', 'second']);
  });

  it('a wrapper-shaped prompt the user really sent still stays — in its place, even when confirmed a chunk later', () => {
    expect(parse([user(CONTEXT_UPDATE), prompt(CONTEXT_UPDATE)]).map((m) => m.content)).toEqual([CONTEXT_UPDATE]);
    const state = createCodexParseState();
    const acc = createCodexParseAccumulator();
    parseCodexRolloutChunk([user('before'), user(CONTEXT_UPDATE)].map((r) => JSON.stringify(r)), state, acc, SID);
    parseCodexRolloutChunk([prompt(CONTEXT_UPDATE), assistant('after')].map((r) => JSON.stringify(r)), state, acc, SID);
    expect(acc.messages.map((m) => m.content)).toEqual(['before', CONTEXT_UPDATE, 'after']);
  });

  it('content search does not find the update', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-envctx-search-'));
    try {
      const rollout = path.join(dir, 'rollout.jsonl');
      writeFileSync(rollout, [user('hello'), user(CONTEXT_UPDATE)].map((r) => JSON.stringify(r)).join('\n') + '\n');
      await expect(rolloutContainsConversationText(rollout, 'permission_profile')).resolves.toBe(false);
      await expect(rolloutContainsConversationText(rollout, 'hello')).resolves.toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('0.164.0 shell, MCP and image-view records (RU-08 v2 #24)', () => {
  const ok = (text: string) => [{ type: 'input_text', text: 'Script completed\nWall time 0.4 seconds\nOutput:\n' }, { type: 'input_text', text }];

  it('a code-mode `tools.exec_command({cmd})` program with no native item restores as a Command card', () => {
    const [card] = tools([
      harness('call_h', 'text(await tools.exec_command({cmd:"rg -n foo",workdir:"D:\\\\repo"}));'),
      harnessOutput('call_h', ok('{"chunk_id":"a1","wall_time_seconds":0.41,"exit_code":1,"original_token_count":3,"output":"boom"}')),
    ]);
    expect(card).toMatchObject({ toolName: 'shell_command', toolInput: { command: 'rg -n foo', workdir: 'D:\\repo' } });
    expect(card.toolResult?.success).toBe(false); // the printed result carries exit code 1
  });

  it('the program\'s native CommandExecution is the one card — no extra program card', () => {
    const cards = tools([
      harness('call_h', 'text(await tools.exec_command({cmd:"ls"}));'),
      completed({ type: 'CommandExecution', id: 'exec-1', command: ['pwsh', '-Command', 'ls'], status: 'completed', exit_code: 0, aggregated_output: 'a.txt' }),
      harnessOutput('call_h', ok('a.txt')),
    ]);
    expect(cards.map((m) => [m.id, m.toolName])).toEqual([['exec-1', 'command_execution']]);
    expect(cards[0].toolResult).toEqual({ success: true, output: 'a.txt' });
  });

  it('a command that outlived its program (yielded "still running") ends as its native card only', () => {
    const cards = tools([
      harness('call_h', 'text(await tools.exec_command({cmd:"sleep 25"}));'),
      harnessOutput('call_h', ok('{"chunk_id":"b2","wall_time_seconds":10.0,"session_id":7,"original_token_count":0,"output":""}')),
      harness('call_w', 'text(await tools.write_stdin({session_id:7,chars:""}));'),
      completed({ type: 'CommandExecution', id: 'exec-2', command: ['bash', '-lc', 'sleep 25'], status: 'completed', exit_code: 0, aggregated_output: '' }),
      harnessOutput('call_w', ok('done')),
    ]);
    expect(cards.map((m) => m.id)).toEqual(['call_w', 'exec-2']);
  });

  it('a yielded command that ends under another single-command program is still its own program\'s (RU-08 v2 verify15 #24)', () => {
    const yielded = () => [
      harness('call_a', 'text(await tools.exec_command({cmd:"npx vitest run"}));'),
      harnessOutput('call_a', ok('{"chunk_id":"a1","wall_time_seconds":10.0,"session_id":9,"original_token_count":0,"output":""}')),
      harness('call_b', 'text(await tools.exec_command({cmd:"Get-Content a.ts"}));'),
      completed({ type: 'CommandExecution', id: 'exec-x', command: ['powershell.exe', '-Command', 'npx vitest run'], status: 'completed', exit_code: 0, aggregated_output: '12 passed' }),
    ];
    // X and Y each one card — neither program card survives.
    const both = tools([
      ...yielded(),
      completed({ type: 'CommandExecution', id: 'exec-y', command: ['powershell.exe', '-Command', 'Get-Content a.ts'], status: 'completed', exit_code: 0, aggregated_output: 'x' }),
      harnessOutput('call_b', ok('x')),
    ]);
    expect(both.map((m) => [m.id, m.toolResult?.output])).toEqual([['exec-x', '12 passed'], ['exec-y', 'x']]);
    // Y left no native record: B's card (Y) stays.
    const bare = tools([...yielded(), harnessOutput('call_b', ok('x'))]);
    expect(bare.map((m) => [m.id, m.toolInput?.command])).toEqual([['call_b', 'Get-Content a.ts'], ['exec-x', "powershell.exe -Command 'npx vitest run'"]]);
  });

  it('the open program keeps a native record of its own command even when the same command is still running', () => {
    const cards = tools([
      harness('call_a', 'text(await tools.exec_command({cmd:"npm test"}));'),
      harnessOutput('call_a', ok('{"chunk_id":"a1","wall_time_seconds":10.0,"session_id":9,"original_token_count":0,"output":""}')),
      harness('call_b', 'text(await tools.exec_command({cmd:"npm test"}));'),
      completed({ type: 'CommandExecution', id: 'exec-b', command: ['bash', '-lc', 'npm test'], status: 'completed', exit_code: 0, aggregated_output: 'ok' }),
      harnessOutput('call_b', ok('ok')),
    ]);
    expect(cards.map((m) => m.id)).toEqual(['call_a', 'exec-b']);
  });

  it('the program card survives a cache resume between its call and its native item', () => {
    const state = createCodexParseState();
    const first = createCodexParseAccumulator();
    parseCodexRolloutChunk([JSON.stringify(harness('call_h', 'text(await tools.exec_command({cmd:"ls"}));'))], state, first, SID);
    // What codexRolloutCache persists and rebuilds: the messages and a JSON round-trip of the state.
    const resumedState = { ...JSON.parse(JSON.stringify({ ...state, realUserPrompts: [] })), realUserPrompts: new Set<string>() };
    const resumed = createCodexParseAccumulator(JSON.parse(JSON.stringify(first.messages)));
    parseCodexRolloutChunk([
      JSON.stringify(completed({ type: 'CommandExecution', id: 'exec-3', command: 'ls', status: 'failed', exit_code: 2, aggregated_output: 'nope' })),
      JSON.stringify(harnessOutput('call_h', ok('nope'))),
    ], resumedState, resumed, SID);
    expect(resumed.messages.map((m) => [m.id, m.toolResult?.success])).toEqual([['exec-3', false]]);
  });

  it('a direct `exec_command` call is a Command card; its exit code and a denial decide the outcome', () => {
    const cards = tools([
      call('c1', 'exec_command', { cmd: 'sleep 14', workdir: '/w' }),
      callOutput('c1', 'Chunk ID: 1a\nWall time: 14.0 seconds\nProcess exited with code 0\nOriginal token count: 0\nOutput:\n'),
      call('c2', 'exec_command', { cmd: 'false' }),
      callOutput('c2', 'Chunk ID: 2b\nWall time: 0.1 seconds\nProcess exited with code 1\nOriginal token count: 0\nOutput:\n'),
      call('c3', 'exec_command', { cmd: 'rm -rf build' }),
      callOutput('c3', 'Wall time: 20.2 seconds\naborted by user'),
    ]);
    expect(cards.map((m) => [m.toolName, m.toolInput?.command, m.toolResult?.success])).toEqual([
      ['shell_command', 'sleep 14', true],
      ['shell_command', 'false', false],
      ['shell_command', 'rm -rf build', false],
    ]);
    expect(cards[0].toolInput).toEqual({ command: 'sleep 14', workdir: '/w' });
  });

  it('a direct MCP call (`namespace: mcp__<server>`) is an MCP card; refusals and failures are failures', () => {
    const cards = tools([
      call('m1', 'hammoc_project_list', {}, 'mcp__hammoc'),
      callOutput('m1', [{ type: 'input_text', text: 'Wall time: 0.02 seconds\nOutput:' }, { type: 'input_text', text: '3 projects' }]),
      call('m2', 'hammoc_snippet_create', { name: 'x' }, 'mcp__hammoc'),
      callOutput('m2', 'MCP tool call requires approval, but approval policy is never'),
      call('m3', 'hammoc_snippet_create', { name: 'y' }, 'mcp__hammoc'),
      callOutput('m3', 'user rejected MCP tool call'),
      call('m4', 'js', { code: 'x' }, 'mcp__cua_repl'),
      completed({ type: 'McpToolCall', id: 'm4', server: 'cua_repl', tool: 'js', arguments: '{"code":"x"}', status: 'failed', error: { message: 'pipe unavailable' } }),
    ]);
    expect(cards.map((m) => [m.toolName, m.toolInput?.server, m.toolInput?.tool, m.toolResult?.success])).toEqual([
      ['mcp_tool_call', 'hammoc', 'hammoc_project_list', true],
      ['mcp_tool_call', 'hammoc', 'hammoc_snippet_create', false],
      ['mcp_tool_call', 'hammoc', 'hammoc_snippet_create', false],
      ['mcp_tool_call', 'cua_repl', 'js', false],
    ]);
    expect(cards[0].toolInput?.arguments).toEqual({});
    expect(cards[3].toolResult?.error).toBe('pipe unavailable');
  });

  it('a single MCP call program is the native McpToolCall card only', () => {
    const cards = tools([
      harness('call_h', 'const r=await tools.mcp__hammoc__hammoc_session_list({limit:50});\ntext(r);'),
      completed({
        type: 'McpToolCall', id: 'exec-m', server: 'hammoc', tool: 'hammoc_session_list', arguments: '{"limit":50}',
        status: 'completed', result: { content: [{ type: 'text', text: '4 session(s)' }] }, duration: { secs: 0, nanos: 5_000_000 },
      }),
      harnessOutput('call_h', ok('4 session(s)')),
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: 'exec-m', toolName: 'mcp_tool_call',
      toolInput: { server: 'hammoc', tool: 'hammoc_session_list', arguments: { limit: 50 } },
      toolResult: { success: true, output: '4 session(s)' }, toolDuration: 5,
    });
  });

  it('a single MCP call program with no native item unwraps to an MCP card', () => {
    const [card] = tools([harness('call_h', 'await tools.mcp__chrome_devtools__take_snapshot({});')]);
    expect(card).toMatchObject({ toolName: 'mcp_tool_call', toolInput: { server: 'chrome_devtools', tool: 'take_snapshot', arguments: {} } });
  });

  describe('image view', () => {
    const RED_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'codex-imageview-parser-'));
    afterAll(() => rmSync(tmp, { recursive: true, force: true }));
    const projectDir = path.join(tmp, 'project');
    // Thumbnail in place first — no async resize racing the cleanup (imagegen test precaution).
    const imageDir = getImageDir(projectDir, SID);
    mkdirSync(imageDir, { recursive: true });
    writeFileSync(path.join(imageDir, buildThumbnailFilename(RED_1PX, 'image/png')!), Buffer.from(RED_1PX, 'base64'));
    const ctx: CodexImageContext = { projectSlug: 'p', projectDir };
    const picture = [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_image', image_url: `data:image/png;base64,${RED_1PX}` }];

    it('a view_image program is the native ImageView card, carrying the picture from the program output', () => {
      const cards = parse([
        harness('call_v', 'const im = await tools.view_image({path:"D:\\\\art\\\\a.png"});\nimage(im.image_url);'),
        completed({ type: 'ImageView', id: 'exec-v', path: 'file:///D:/art/a.png' }),
        harnessOutput('call_v', picture),
      ], ctx).filter((m) => m.type === 'tool_use');
      expect(cards.map((m) => [m.id, m.toolName])).toEqual([['exec-v', 'image_view']]);
      expect(cards[0].toolInput?.path).toMatch(/a\.png$/);
      expect(cards[0].toolInput?.path).not.toMatch(/^file:/);
      expect(cards[0].toolResult?.images).toHaveLength(1);
    });

    it('a direct view_image call is a View Image card', () => {
      const [card] = parse([call('v1', 'view_image', { path: '/w/a.png' }), callOutput('v1', picture.slice(1))], ctx);
      expect(card).toMatchObject({ toolName: 'image_view', toolInput: { path: '/w/a.png' }, toolResult: { success: true } });
      expect(card.toolResult?.images).toHaveLength(1);
    });

    // RU-08 v2 verify19 신규-A (#29): "one picture, one card" is for a generated
    // picture handed back when its cell is collected — not for two calls that
    // return the same file, which the live stream drew as two pictured cards.
    const mcpPicture = { type: 'image', data: RED_1PX, mimeType: 'image/png' };
    const viewTwice = [
      call('v1', 'view_image', { path: '/w/a.png' }), completed({ type: 'ImageView', id: 'v1', path: 'file:///w/a.png' }), callOutput('v1', picture.slice(1)),
      call('v2', 'view_image', { path: '/w/a.png' }), completed({ type: 'ImageView', id: 'v2', path: 'file:///w/a.png' }), callOutput('v2', picture.slice(1)),
    ];
    const imageCounts = (messages: ReturnType<typeof parse>) =>
      messages.filter((m) => m.type === 'tool_use').map((m) => [m.id, m.toolResult?.images?.length ?? 0]);

    it('the same file viewed twice keeps its picture on both cards', () => {
      expect(imageCounts(parse(viewTwice, ctx))).toEqual([['v1', 1], ['v2', 1]]);
    });

    it('two MCP results with the same picture keep it on both cards', () => {
      const mcp = (id: string) => completed({
        type: 'McpToolCall', id, server: 'chrome_devtools', tool: 'take_screenshot', arguments: '{}',
        status: 'completed', result: { content: [mcpPicture] },
      });
      expect(imageCounts(parse([mcp('m1'), mcp('m2')], ctx))).toEqual([['m1', 1], ['m2', 1]]);
    });

    it('a cache-resumed parse keeps the second view\'s picture too', () => {
      const state = createCodexParseState();
      const first = createCodexParseAccumulator();
      parseCodexRolloutChunk(viewTwice.slice(0, 3).map((r) => JSON.stringify(r)), state, first, SID, ctx);
      const resumed = createCodexParseAccumulator(JSON.parse(JSON.stringify(first.messages)));
      parseCodexRolloutChunk(viewTwice.slice(3).map((r) => JSON.stringify(r)), state, resumed, SID, ctx);
      expect(imageCounts(resumed.messages)).toEqual([['v1', 1], ['v2', 1]]);
    });

    it('a generated picture and its collection are still one picture', () => {
      const messages = parse([
        completed({ type: 'Extension', kind: 'image_gen.generation', id: 'gen-1', result: RED_1PX }),
        call('w1', 'wait', { cell_id: '1' }), callOutput('w1', picture),
      ], ctx);
      expect(imageCounts(messages)).toEqual([['gen-1', 1], ['w1', 0]]);
    });

    it('a cache-resumed collection of a generated picture is still filtered', () => {
      const state = createCodexParseState();
      const first = createCodexParseAccumulator();
      parseCodexRolloutChunk([JSON.stringify(completed({ type: 'Extension', kind: 'image_gen.generation', id: 'gen-1', result: RED_1PX }))], state, first, SID, ctx);
      const resumed = createCodexParseAccumulator(JSON.parse(JSON.stringify(first.messages)));
      parseCodexRolloutChunk([call('w1', 'wait', { cell_id: '1' }), callOutput('w1', picture)].map((r) => JSON.stringify(r)), state, resumed, SID, ctx);
      expect(imageCounts(resumed.messages)).toEqual([['gen-1', 1], ['w1', 0]]);
    });

    it('an MCP program whose output echoes the native item\'s picture shows it once', () => {
      const messages = parse([
        harness('call_s', 'const r=await tools.mcp__chrome_devtools__take_screenshot({});\nimage(r);'),
        completed({
          type: 'McpToolCall', id: 'exec-s', server: 'chrome_devtools', tool: 'take_screenshot', arguments: '{}',
          status: 'completed', result: { content: [mcpPicture] },
        }),
        harnessOutput('call_s', picture),
      ], ctx);
      expect(imageCounts(messages)).toEqual([['exec-s', 1]]);
    });
  });

  it('a multi-call program and the legacy shell_command dialect keep today\'s cards', () => {
    const cards = tools([
      harness('call_multi', 'await tools.exec_command({cmd:"a"}); await tools.exec_command({cmd:"b"});'),
      completed({ type: 'CommandExecution', id: 'exec-a', command: 'a', status: 'completed', exit_code: 0, aggregated_output: '' }),
      harnessOutput('call_multi', ok('')),
      harness('call_old', 'const r = await tools.shell_command({"command":"echo hi"}); text(r.output)'),
      harnessOutput('call_old', ok('hi')),
    ]);
    expect(cards.map((m) => [m.id, m.toolName])).toEqual([
      ['call_multi', 'exec'], ['exec-a', 'command_execution'], ['call_old', 'shell_command'],
    ]);
  });

  it('a patch program that also runs a unified-exec command keeps its File Change card', () => {
    const [card] = tools([
      harness('call_p', 'await tools.apply_patch("*** Begin Patch\\n*** Update File: a.ts\\n@@\\n-1\\n+2\\n*** End Patch\\n"); text(await tools.exec_command({cmd:"npm test"}));'),
    ]);
    expect(card.toolName).toBe('apply_patch');
  });
});

describe('sub-agent collaboration calls (RU-08 v2 verify14 신규-A)', () => {
  const SECRET = 'gAAAAABq5rS3RBKkcRqt7zZaNu-G4Sw8zQK6VP-3hOhNBZFxfCDskDlJ';

  it('a collaboration call restores under the live vocabulary, never with the encrypted message', () => {
    const messages = parse([
      call('s1', 'spawn_agent', { task_name: 'stop_steering', message: SECRET }, 'collaboration'),
      callOutput('s1', '{"task_name":"/root/stop_steering"}'),
      call('s2', 'send_message', { target: 'stop_steering', message: SECRET }, 'collaboration'),
      callOutput('s2', ''),
      call('s3', 'list_agents', {}, 'collaboration'),
      callOutput('s3', 'aborted before dispatch'),
    ]);
    expect(messages.map((m) => [m.toolName, m.toolInput, m.toolResult?.success])).toEqual([
      ['collab_agent_tool_call', { tool: 'spawnAgent', receiverAgents: ['stop_steering'] }, true],
      ['collab_agent_tool_call', { tool: 'sendMessage', receiverAgents: ['stop_steering'] }, true],
      ['collab_agent_tool_call', { tool: 'listAgents' }, false],
    ]);
    expect(JSON.stringify(messages)).not.toContain('gAAAA');
  });

  it('the native SubAgentActivity / CollabAgentToolCall of the same id decides the card, one per call', () => {
    const cards = tools([
      call('s1', 'spawn_agent', { task_name: 'stop_steering', message: SECRET }, 'collaboration'),
      completed({ type: 'SubAgentActivity', id: 's1', kind: 'started', agent_thread_id: 'th-1', agent_path: '/root/stop_steering', model: 'gpt-x', reasoning_effort: 'xhigh' }),
      callOutput('s1', '{"task_name":"/root/stop_steering"}'),
      call('w1', 'wait_agent', { timeout_ms: 10000 }, 'collaboration'),
      callOutput('w1', '{"message":"Wait timed out.","timed_out":true}'),
      completed({ type: 'CollabAgentToolCall', id: 'w1', tool: 'wait', status: 'completed', sender_thread_id: 'th-0', receiver_thread_ids: [], receiver_agents: [], agents_states: {} }),
      completed({ type: 'SubAgentActivity', id: 'subagent-completed-1', kind: 'completed', agent_thread_id: 'th-1', agent_path: '/root/stop_steering' }),
    ]);
    expect(cards.map((m) => [m.id, m.toolName, m.toolInput])).toEqual([
      ['s1', 'sub_agent_activity', { kind: 'started', agentThreadId: 'th-1', agentPath: '/root/stop_steering', model: 'gpt-x', reasoningEffort: 'xhigh' }],
      ['w1', 'collab_agent_tool_call', { tool: 'wait', senderThreadId: 'th-0', receiverThreadIds: [], receiverAgents: [], agentsStates: {} }],
      ['subagent-completed-1', 'sub_agent_activity', { kind: 'completed', agentThreadId: 'th-1', agentPath: '/root/stop_steering' }],
    ]);
    expect(cards[1].toolResult).toEqual({ success: true, output: '{"message":"Wait timed out.","timed_out":true}' });
  });

  it('a call without a namespace keeps its name', () => {
    expect(tools([call('k1', 'sleep', { ms: 10 }, 'clock'), call('k2', 'wait', {})]).map((m) => m.toolName)).toEqual(['sleep', 'wait']);
  });
});

describe('a local compaction\'s summary answer is not a bubble (RU-08 v2 #25)', () => {
  const PREFIX = 'Another language model started to solve this problem and produced a summary of its thinking process.';
  const compacted = (message: string) => ({ type: 'compacted', timestamp, payload: { message, replacement_history: [] } });

  it('the summary turn\'s answer goes; the divider stays', () => {
    const messages = parse([user('work'), assistant('answer'), assistant('Summary: we did X'), compacted(`${PREFIX}\nSummary: we did X`)]);
    expect(messages.map((m) => [m.type, m.content])).toEqual([
      ['user', 'work'], ['assistant', 'answer'], ['system', 'Conversation compacted'],
    ]);
  });

  it('a remote compaction (empty message) keeps the answer before it', () => {
    expect(parse([assistant('answer'), compacted('')]).map((m) => m.content)).toEqual(['answer', 'Conversation compacted']);
  });

  it('an ordinary answer the summary does not end with stays', () => {
    expect(parse([assistant('answer'), compacted(`${PREFIX}\nSomething else`)]).map((m) => m.content))
      .toEqual(['answer', 'Conversation compacted']);
  });
});

describe('a code-mode web search restores as the live Web Search card (RU-08 v2 verify27 신규-A · #34)', () => {
  // [observed] 0.164.0 rollouts (2026-11 survey): no `web_search_call` item — a
  // search is a `tools.web__run(…)` program plus, while it is open, a native
  // `Extension` item of kind `web.search` carrying `query`, `action` and `results`.
  const ok = (text: string) => [{ type: 'input_text', text: 'Script completed\nWall time 2.1 seconds\nOutput:\n' }, { type: 'input_text', text }];
  const webSearch = (id: string, query: string, action: Record<string, unknown>, status?: string) => completed({
    type: 'Extension', kind: 'web.search', id, query, action, results: [{ title: 'Result', url: 'https://example.com' }],
    ...(status ? { status } : {}),
  });

  it('a single `web__run` search program is one web_search card (query + action), no exec card', () => {
    const cards = tools([
      harness('call_w', 'text(await tools.web__run({search_query:[{q:\'vitest browser mode\'}],response_length:"long"}));'),
      webSearch('exec-w1', 'vitest browser mode', { type: 'search', query: 'vitest browser mode' }),
      harnessOutput('call_w', ok('search results …')),
    ]);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: 'exec-w1', toolName: 'web_search',
      toolInput: { query: 'vitest browser mode', action: { type: 'search', query: 'vitest browser mode' } },
      toolResult: { success: true },
    });
    expect(cards[0].toolInput).not.toHaveProperty('results');
    expect(cards[0].toolInput).not.toHaveProperty('kind');
  });

  it('a page open (`action.type: openPage`) is the same card; one card per native item', () => {
    const cards = tools([
      harness('call_o', 'text(await tools.web__run({open:[{ref_id:"https://example.com/a"},{ref_id:"https://example.com/b"}]}));'),
      webSearch('exec-o1', '', { type: 'openPage', url: 'https://example.com/a' }),
      webSearch('exec-o2', '', { type: 'openPage', url: 'https://example.com/b' }),
      harnessOutput('call_o', ok('page text …')),
    ]);
    expect(cards.map((m) => [m.id, m.toolName, (m.toolInput?.action as { url?: string }).url])).toEqual([
      ['exec-o1', 'web_search', 'https://example.com/a'], ['exec-o2', 'web_search', 'https://example.com/b'],
    ]);
  });

  it('a search that failed restores as a failure', () => {
    const [card] = tools([
      harness('call_f', 'text(await tools.web__run({search_query:[{q:"x"}]}));'),
      webSearch('exec-f', 'x', { type: 'search', query: 'x' }, 'failed'),
      harnessOutput('call_f', ok('')),
    ]);
    expect(card).toMatchObject({ id: 'exec-f', toolName: 'web_search', toolResult: { success: false } });
  });

  it('a shell + web search program keeps its exec card and gains both native cards', () => {
    const cards = tools([
      harness('call_m', 'const [a,b]=await Promise.allSettled([tools.exec_command({cmd:"ls"}), tools.web__run({search_query:[{q:"y"}]})]);'),
      completed({ type: 'CommandExecution', id: 'exec-c', command: 'ls', status: 'completed', exit_code: 0, aggregated_output: 'a.txt' }),
      webSearch('exec-s', 'y', { type: 'search', query: 'y' }),
      harnessOutput('call_m', ok('')),
    ]);
    expect(cards.map((m) => [m.id, m.toolName])).toEqual([
      ['call_m', 'exec'], ['exec-c', 'command_execution'], ['exec-s', 'web_search'],
    ]);
  });

  it('a `web__run` program with no native item keeps its exec card (no invented search card)', () => {
    const cards = tools([
      harness('call_n', 'text(await tools.web__run({search_query:[{q:"z"}]}));'),
      harnessOutput('call_n', ok('results')),
    ]);
    expect(cards.map((m) => [m.id, m.toolName])).toEqual([['call_n', 'exec']]);
  });

  it('an Extension of another kind (image generation) is not a web search card', () => {
    expect(tools([
      completed({ type: 'Extension', kind: 'image_gen.generation', id: 'ig-1', result: 'iVBORw0KGgo=', revisedPrompt: 'p' }),
    ])).toEqual([]);
  });
});

describe('a program that ended in an exception restores as a failure (RU-08 v2 verify31 신규-A · #36)', () => {
  const failed = (error: string) => [
    { type: 'input_text', text: 'Script failed\nWall time 0.0 seconds\nOutput:\n' },
    { type: 'input_text', text: `Script error: ${error}` },
  ];
  const ok = (text: string) => [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text }];

  it('a single MCP call to a tool the program does not have is a failed MCP card carrying the script error', () => {
    const [card] = tools([
      harness('call_f', 'text(JSON.stringify(await tools.mcp__hammoc__hammoc_board_list({})));'),
      harnessOutput('call_f', failed('TypeError: tools.mcp__hammoc__hammoc_board_list is not a function')),
    ]);
    expect(card).toMatchObject({ toolName: 'mcp_tool_call', toolResult: { success: false } });
    expect(card.toolResult?.error).toContain('Script error: TypeError: tools.mcp__hammoc__hammoc_board_list is not a function');
    expect(card.toolResult).not.toHaveProperty('output');
  });

  it('the same ending as one string fails too', () => {
    const [card] = tools([
      harness('call_s', 'text(JSON.stringify(await tools.mcp__hammoc__hammoc_board_list({})));'),
      harnessOutput('call_s', 'Script failed\nWall time 0.0 seconds\nOutput:\nScript error: TypeError: x is not a function'),
    ]);
    expect(card.toolResult?.success).toBe(false);
  });

  it('a single shell call and a many-call program that threw are failures as well', () => {
    const cards = tools([
      harness('call_sh', 'text(await tools.exec_command({cmd:"ls"}));'),
      harnessOutput('call_sh', failed('TypeError: boom')),
      harness('call_many', 'const a = await tools.exec_command({cmd:"ls"}); const b = await tools.exec_command({cmd:"pwd"});'),
      harnessOutput('call_many', failed('ReferenceError: c is not defined')),
    ]);
    expect(cards.map((m) => [m.toolName, m.toolResult?.success])).toEqual([['shell_command', false], ['exec', false]]);
  });

  it('a program that completed stays a success (control)', () => {
    const [card] = tools([
      harness('call_ok', 'text(JSON.stringify(await tools.mcp__hammoc__hammoc_board_list({})));'),
      harnessOutput('call_ok', ok('{"issues":[]}')),
    ]);
    expect(card.toolResult?.success).toBe(true);
  });
});

describe('a command that failed without output restores with its reason (RU-08 v2 verify32 신규-A · #38)', () => {
  const INTERRUPTED = 'Ended without output or an exit code — the command was interrupted.';
  const turnAborted = event({ type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' });
  const cutOff = (id: string, command: string) =>
    completed({ type: 'CommandExecution', id, command: ['/bin/bash', '-lc', command], status: 'failed', exit_code: -1, aggregated_output: '' });

  it('A — a many-call program cut off by Stop keeps its card, and the late command card names the interruption', () => {
    const cards = tools([
      harness('call_m', 'const r = await tools.exec_command({cmd:"sleep 31"}); text(await tools.write_stdin({session_id:r.session_id,chars:""}));'),
      harnessOutput('call_m', 'aborted by user after 5.5s'),
      turnAborted,
      cutOff('exec-a', 'sleep 31'),
    ]);
    expect(cards.map((m) => [m.id, m.toolName])).toEqual([['call_m', 'exec'], ['exec-a', 'command_execution']]);
    expect(cards[1].toolResult).toEqual({ success: false, error: INTERRUPTED });
  });

  it('B — a single-call shell program cut off by Stop is one command card carrying the abort text', () => {
    const cards = tools([
      harness('call_b', 'text(await tools.exec_command({cmd:"sleep 30"}));'),
      harnessOutput('call_b', 'aborted by user after 3.8s'),
      turnAborted,
      cutOff('exec-b', 'sleep 30'),
    ]);
    expect(cards.map((m) => [m.id, m.toolName])).toEqual([['exec-b', 'command_execution']]);
    expect(cards[0].toolResult).toEqual({ success: false, error: 'aborted by user after 3.8s' });
  });

  // RU-03.1 v2 verify24 신규-A — the late command item follows the stop card's
  // event, yet the card closes the turn: the whole list must end with it.
  describe('the stop card stays at the end of the turn the late command item belongs to', () => {
    const shape = (messages: Array<{ id: string; type: string; subtype?: string }>) =>
      messages.map((m) => (m.subtype === 'abort' ? 'STOP' : `${m.type}:${m.id}`));
    const shapeA = [
      user('p'),
      harness('call_m', 'const r = await tools.exec_command({cmd:"sleep 31"}); text(await tools.write_stdin({session_id:r.session_id,chars:""}));'),
      harnessOutput('call_m', 'aborted by user after 5.5s'),
      turnAborted, user(STOP_ROW_DEVELOPER, 'developer'),
      cutOff('exec-a', 'sleep 31'),
    ];
    const shapeB = [
      user('p'),
      harness('call_b', 'text(await tools.exec_command({cmd:"sleep 30"}));'),
      harnessOutput('call_b', 'aborted by user after 3.8s'),
      turnAborted, user(STOP_ROW_DEVELOPER, 'developer'),
      cutOff('exec-b', 'sleep 30'),
    ];

    it('A — the cut-off command card lands above the card', () => {
      const messages = parse(shapeA);
      expect(shape(messages)).toEqual(['user:thread-v164-ri-1', 'tool_use:call_m', 'tool_use:exec-a', 'STOP']);
    });

    it('B — the one command card of the turn lands above the card', () => {
      expect(shape(parse(shapeB))).toEqual(['user:thread-v164-ri-1', 'tool_use:exec-b', 'STOP']);
    });

    it('the next turn still follows the card, and its own items land after its prompt', () => {
      const messages = parse([...shapeB, user('q'), completed({ type: 'CommandExecution', id: 'exec-q', command: 'ls', status: 'completed', exit_code: 0, aggregated_output: 'a' })]);
      expect(shape(messages)).toEqual(['user:thread-v164-ri-1', 'tool_use:exec-b', 'STOP', 'user:thread-v164-ri-7', 'tool_use:exec-q']);
    });

    it('a late item in a later chunk lands the same as in one chunk', () => {
      const state = createCodexParseState();
      const acc = createCodexParseAccumulator();
      const lines = shapeB.map((r) => JSON.stringify(r));
      parseCodexRolloutChunk(lines.slice(0, 5), state, acc, SID);
      parseCodexRolloutChunk(lines.slice(5), state, acc, SID);
      expect(shape(acc.messages)).toEqual(shape(parse(shapeB)));
    });

    it('a tail-window parse keeps the same order and ids as a whole-file parse', () => {
      const records = shapeA.map((r, i) => ({ ...r, ordinal: i }));
      const whole = shape(parse(records));
      const tail = shape(parse(records.slice(3)));
      expect(tail).toEqual(['tool_use:exec-a', 'STOP']);
      expect(whole.slice(-2)).toEqual(tail);
      expect(parse(records.slice(3)).find((m) => m.subtype === 'abort')!.id)
        .toBe(parse(records).find((m) => m.subtype === 'abort')!.id);
    });
  });

  it('C — a failed item with no exit code reads as interrupted, as the live card does', () => {
    const [card] = tools([
      completed({ type: 'CommandExecution', id: 'exec-c', command: 'sleep 20', status: 'failed', aggregated_output: '' }),
    ]);
    expect(card.toolResult).toEqual({ success: false, error: INTERRUPTED });
  });

  it('D — a silent non-zero exit reads its exit code', () => {
    const [card] = tools([
      completed({ type: 'CommandExecution', id: 'exec-d', command: 'false', status: 'failed', exit_code: 1, aggregated_output: '' }),
    ]);
    expect(card.toolResult).toEqual({ success: false, error: 'Exit code: 1' });
  });

  // RU-08 v2 #42 — a command that outlived its wait (`yield_time_ms`) came back
  // "still running"; the engine stopped it when the turn ended and recorded the
  // same `failed` / -1 / empty shape as a Stop. Fixtures follow the 0.164.0
  // probe of the #42 fix (2026-12-01): the item lands only in the rollout, after the turn.
  const STILL_RUNNING = 'Still running when the turn ended, so it was stopped.';
  const yieldedText = 'Chunk ID: 905f00\nWall time: 1.0006 seconds\nProcess running with session ID 83682\nOriginal token count: 0\nOutput:\n';

  it('E — a direct call that came back still running reads "still running when the turn ended", not interrupted', () => {
    const [card] = tools([
      call('call_y', 'exec_command', { cmd: 'sleep 60', yield_time_ms: 1000 }),
      callOutput('call_y', yieldedText),
      assistant('PLAN_DONE'),
      event({ type: 'task_complete', turn_id: 't1' }),
      cutOff('call_y', 'sleep 60'),
    ]);
    expect(card.toolResult).toEqual({ success: false, error: STILL_RUNNING });
  });

  it('F — a single-call program whose command came back still running restores the late card the same way', () => {
    const cards = tools([
      harness('call_p', 'text(await tools.exec_command({cmd:"sleep 60", yield_time_ms:1000}));'),
      harnessOutput('call_p', [
        { type: 'input_text', text: 'Script completed\nWall time 1.0 seconds\nOutput:\n' },
        { type: 'input_text', text: '{"chunk_id":"7a9f0d","wall_time_seconds":1.0011,"session_id":7,"original_token_count":0,"output":""}' },
      ]),
      assistant('done'),
      event({ type: 'task_complete', turn_id: 't1' }),
      cutOff('exec-y', 'sleep 60'),
    ]);
    expect(cards.map((m) => [m.id, m.toolName])).toEqual([['exec-y', 'command_execution']]);
    expect(cards[0].toolResult).toEqual({ success: false, error: STILL_RUNNING });
  });

  it('G — controls: a direct call Stop cut off, and one with no "still running" result, still read as interrupted', () => {
    const cards = tools([
      call('call_s', 'exec_command', { cmd: 'sleep 60', yield_time_ms: 30000 }),
      callOutput('call_s', 'Wall time: 3.2 seconds\naborted by user'),
      turnAborted,
      cutOff('call_s', 'sleep 60'),
      user('again'),
      call('call_n', 'exec_command', { cmd: 'sleep 5' }),
      callOutput('call_n', 'Chunk ID: 1\nWall time: 0.1 seconds\nOutput:\n'),
      cutOff('call_n', 'sleep 5'),
    ]);
    expect(cards.map((m) => m.toolResult)).toEqual([
      { success: false, error: INTERRUPTED },
      { success: false, error: INTERRUPTED },
    ]);
  });

  it('a non-command native item that failed silently gets a reason, never an empty error', () => {
    const [card] = tools([completed({ type: 'ImageView', id: 'iv-x', path: 'D:\\gone.png', status: 'failed' })]);
    expect(card.toolResult?.success).toBe(false);
    expect(card.toolResult?.error).toBeTruthy();
  });

  it('controls: a failure with output keeps it, a success stays, a dispatch-aborted program keeps its own card', () => {
    const cards = tools([
      completed({ type: 'CommandExecution', id: 'exec-o', command: 'false', status: 'failed', exit_code: 2, aggregated_output: 'boom' }),
      completed({ type: 'CommandExecution', id: 'exec-s', command: 'ls', status: 'completed', exit_code: 0, aggregated_output: 'a.txt' }),
      harness('call_nd', 'text(await tools.exec_command({cmd:"sleep 9"}));'),
      harnessOutput('call_nd', 'aborted before dispatch'),
      turnAborted,
      user('again'),
      harness('call_many', 'const a = await tools.exec_command({cmd:"sleep 9"}); const b = await tools.exec_command({cmd:"ls"});'),
      completed({ type: 'CommandExecution', id: 'exec-9', command: ['/bin/bash', '-lc', 'sleep 9'], status: 'completed', exit_code: 0, aggregated_output: '' }),
    ]);
    expect(cards.map((m) => [m.id, m.toolResult])).toEqual([
      ['exec-o', { success: false, error: 'boom' }],
      ['exec-s', { success: true, output: 'a.txt' }],
      ['call_nd', { success: false, error: 'aborted before dispatch' }],
      ['call_many', undefined],
      ['exec-9', { success: true, output: '' }],
    ]);
  });
});
