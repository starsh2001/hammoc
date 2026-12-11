import { describe, expect, it } from 'vitest';
import {
  createCodexParseAccumulator,
  createCodexParseState,
  parseCodexRolloutChunk,
} from '../codexHistoryParser.js';

const timestamp = '2026-10-05T00:00:00Z';
const message = (text: string) => ({
  type: 'response_item', timestamp,
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});

function parse(records: unknown[]) {
  const acc = createCodexParseAccumulator();
  parseCodexRolloutChunk(records.map((r) => JSON.stringify(r)), createCodexParseState(), acc, 'thread-parity');
  return acc.messages;
}

describe('Codex history matches accepted prompts and executed tools', () => {
  it('keeps an HTML-leading user prompt without legacy user_message events while filtering real context wrappers', () => {
    expect(parse([
      message('<environment_context>\n<cwd>D:/repo</cwd>\n</environment_context>'),
      message('<div>hello</div> 설명해 줘.'),
      message('# AGENTS.md 파일의 역할을 설명해 줘.'),
    ]).map((m) => m.content)).toEqual(['<div>hello</div> 설명해 줘.', '# AGENTS.md 파일의 역할을 설명해 줘.']);
  });

  it('uses modern UserMessage events to distinguish a real prompt from injected user-role content', () => {
    const prompt = '<environment_context>\n<cwd>D:/repo</cwd>\n</environment_context>';
    expect(parse([
      message('<permissions instructions>injected</permissions instructions>'),
      message(prompt),
      { type: 'event_msg', timestamp, payload: { type: 'item_completed', item: {
        type: 'UserMessage', id: 'real-user', content: [{ type: 'text', text: prompt, text_elements: [] }],
      } } },
    ]).map((m) => m.content)).toEqual([prompt]);
  });

  it('restores a native failed execution even when the enclosing harness itself completes successfully', () => {
    const messages = parse([
      { type: 'response_item', timestamp, payload: { type: 'custom_tool_call', name: 'exec', call_id: 'harness', input: 'text(await tools.exec_command({cmd:"exit 1"}));' } },
      { type: 'event_msg', timestamp, payload: { type: 'item_completed', item: {
        type: 'CommandExecution', id: 'exec-inner', command: 'exit 1', cwd: 'D:/repo', status: 'failed',
        exit_code: 1, aggregated_output: 'command failed', duration: { secs: 1, nanos: 250_000_000 },
      } } },
      { type: 'response_item', timestamp, payload: { type: 'custom_tool_call_output', call_id: 'harness', output: [{ type: 'input_text', text: 'Script completed' }] } },
    ]);
    expect(messages.find((m) => m.id === 'exec-inner')).toMatchObject({
      toolName: 'command_execution', toolInput: { command: 'exit 1', cwd: 'D:/repo' },
      toolResult: { success: false, error: 'command failed' }, toolDuration: 1250,
    });
    // The program's own card gives way to the command it ran (the live stream
    // never shows it — RU-08 v2 #24 ④); its success never masks the failure.
    expect(messages.map((m) => m.id)).toEqual(['exec-inner']);
  });

  it('restores the command line a current rollout persists as an argv array', () => {
    const messages = parse([
      { type: 'event_msg', timestamp, payload: { type: 'item_completed', item: {
        type: 'CommandExecution', id: 'exec-argv',
        command: ['C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', '-Command', "Get-Content -LiteralPath 'docs/a b.md'"],
        cwd: 'file:///D:/repo', status: 'completed', exit_code: 0, aggregated_output: 'ok',
      } } },
    ]);
    expect(messages[0]).toMatchObject({
      toolName: 'command_execution',
      toolInput: {
        command: `'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -Command 'Get-Content -LiteralPath '"'"'docs/a b.md'"'"''`,
        cwd: 'file:///D:/repo',
      },
      toolResult: { success: true, output: 'ok' },
    });
  });

  it('merges a native completion into an already recorded call with the same id', () => {
    const messages = parse([
      { type: 'response_item', timestamp, payload: { type: 'function_call', name: 'shell_command', call_id: 'exec-one', arguments: '{"command":"exit 1"}' } },
      { type: 'event_msg', timestamp, payload: { type: 'item_completed', item: {
        type: 'CommandExecution', id: 'exec-one', command: 'exit 1', status: 'failed', exit_code: 1, aggregated_output: 'failed',
      } } },
      { type: 'response_item', timestamp, payload: { type: 'function_call_output', call_id: 'exec-one', output: [{ type: 'input_text', text: 'Exit code: 1\nOutput:\nfailed' }] } },
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0].toolResult).toMatchObject({ success: false, error: expect.stringContaining('failed') });
  });

  it('does not overwrite a native failure with a metadata-free output envelope', () => {
    const messages = parse([
      { type: 'response_item', timestamp, payload: { type: 'function_call', name: 'shell_command', call_id: 'exec-one', arguments: '{"command":"exit 1"}' } },
      { type: 'event_msg', timestamp, payload: { type: 'item_completed', item: {
        type: 'CommandExecution', id: 'exec-one', command: 'exit 1', status: 'failed', exit_code: 1,
        aggregated_output: 'native failure', duration: { secs: 1, nanos: 0 },
      } } },
      { type: 'response_item', timestamp, payload: { type: 'function_call_output', call_id: 'exec-one', output: [{ type: 'input_text', text: 'Script completed' }] } },
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ toolResult: { success: false, error: 'native failure' }, toolDuration: 1000 });
  });

  it.each(['a new prompt', '<environment_context>\n<cwd>D:/repo</cwd>\n</environment_context>'])('restores a late UserMessage confirmation in the original position: %s', (prompt) => {
    const state = createCodexParseState();
    const acc = createCodexParseAccumulator();
    const feed = (records: unknown[]) => parseCodexRolloutChunk(records.map((r) => JSON.stringify(r)), state, acc, 'thread-parity');
    const userEvent = (text: string) => ({ type: 'event_msg', timestamp, payload: { type: 'item_completed', item: {
      type: 'UserMessage', id: text, content: [{ type: 'text', text }],
    } } });
    feed([message('previous'), userEvent('previous')]);
    feed([message(prompt), { type: 'response_item', timestamp, payload: {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'following answer' }],
    } }]);
    feed([userEvent(prompt)]);
    expect(acc.messages.map((m) => m.content)).toEqual(['previous', prompt, 'following answer']);
  });

  it('marks a compaction with the divider a Claude compact boundary renders as', () => {
    const messages = parse([
      message('before'),
      { type: 'compacted', timestamp, ordinal: 7, payload: { message: '', replacement_history: [] } },
      message('after'),
    ]);
    expect(messages.map((m) => [m.type, m.subtype, m.content])).toEqual([
      ['user', undefined, 'before'],
      ['system', 'compact_boundary', 'Conversation compacted'],
      ['user', undefined, 'after'],
    ]);
    // Position-independent id, like every other record's.
    expect(messages[1].id).toBe('thread-parity-ri-8');
  });

  it.each([
    'Exit code: 1\nWall time: 0.1 seconds\nOutput:\nfailed',
    '{"output":"failed","metadata":{"exit_code":1}}',
    '{"output":"failed","exit_code":1}',
  ])('retains failure metadata from a content-block output: %s', (text) => {
    const messages = parse([
      { type: 'response_item', timestamp, payload: { type: 'function_call', name: 'shell_command', call_id: 'failed-call', arguments: '{"command":"exit 1"}' } },
      { type: 'response_item', timestamp, payload: { type: 'function_call_output', call_id: 'failed-call', output: [{ type: 'input_text', text }] } },
    ]);
    expect(messages[0].toolResult).toMatchObject({ success: false, error: expect.stringContaining('failed') });
  });
});
