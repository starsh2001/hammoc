/**
 * RU-01.1.2 v2 verdict regressions (Story 65.4) — #1 array tool_result, #4 array
 * queued_command prompt, #10 whole-file string read, #11 quoted local-command tags.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import type { RawJSONLMessage } from '@hammoc/shared';
import { parseJSONLFile, transformToHistoryMessages, cleanCommandTags, modelSwitchOfCommand } from '../historyParser.js';

vi.mock('fs/promises');
vi.mock('fs', () => ({ existsSync: vi.fn(), createReadStream: vi.fn() }));
vi.mock('../sessionService.js', () => ({
  sessionService: { getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`) },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('sharp', () => ({ default: vi.fn() }));

const mockFs = vi.mocked(fs);

/** Serve `content` through the mocked `fs.open` handle; `maxRead` caps one read (a short read). */
function mockTranscript(content: string, maxRead = Infinity): void {
  const bytes = Buffer.from(content, 'utf-8');
  const handle = {
    stat: vi.fn().mockResolvedValue({ size: bytes.length }),
    read: vi.fn(async (buf: Buffer, offset: number, length: number, position: number) => {
      const n = Math.max(0, Math.min(length, maxRead, bytes.length - position));
      bytes.copy(buf, offset, position, position + n);
      return { bytesRead: n, buffer: buf };
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };
  mockFs.open.mockResolvedValue(handle as unknown as Awaited<ReturnType<typeof fs.open>>);
}

/** The full parse's reference rules as they were defined: one string, trimmed, split. */
function referenceParse(content: string): unknown[] {
  return content.trim().split('\n').filter(Boolean).flatMap((line, i) => {
    try {
      const r = JSON.parse(line);
      if (!r.uuid) r.uuid = `__line-${i}`;
      return [r];
    } catch {
      return [];
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(existsSync).mockReturnValue(true);
});

describe('#10 parseJSONLFile never reads the transcript as one string', () => {
  it('parses a transcript a whole-file string read cannot hold', async () => {
    // Past V8's string limit (~512MB) a whole-file read throws this — the full parse,
    // and with it the transcript cache's fallback, then failed to load the session.
    mockFs.readFile.mockRejectedValue(new RangeError('Invalid string length'));
    mockTranscript('{"uuid":"a","type":"user"}\n{"uuid":"b","type":"assistant","parentUuid":"a"}\n');

    const records = await parseJSONLFile('/big.jsonl');

    expect(records.map((r) => r.uuid)).toEqual(['a', 'b']);
  });

  it.each([
    ['plain', '{"uuid":"a"}\n{"uuid":"b"}\n'],
    ['no trailing newline', '{"uuid":"a"}\n{"uuid":"b"}'],
    ['uuid-less rows after blank and whitespace lines', '\n  \n{"type":"queue-operation"}\n\n   \n{"type":"queue-operation"}\n'],
    ['CRLF', '{"uuid":"a"}\r\n{"type":"x"}\r\n'],
    ['BOM and multibyte text', '﻿{"uuid":"a","t":"한글 ✓"}\n{"uuid":"b","t":"日本語"}\n'],
    ['last line valid only once trimmed', '{"uuid":"a"}\n{"uuid":"b"} \n\n  '],
    ['trimmable line followed by more content', '{"uuid":"a"} \n{"uuid":"b"}\n'],
    ['invalid lines', 'garbage\n{"uuid":"a"}\n{"partial'],
  ])('matches the reference rules across short reads — %s', async (_name, content) => {
    for (const maxRead of [Infinity, 1, 3, 7]) {
      mockTranscript(content, maxRead);
      expect(await parseJSONLFile('/t.jsonl')).toEqual(referenceParse(content));
    }
  });
});

describe('#1 array-form tool_result content survives the reload', () => {
  const toolUse = (id: string): RawJSONLMessage => ({
    uuid: `u-${id}`,
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: {} }] },
    timestamp: '2026-01-15T10:00:00Z',
  });
  const result = (id: string, content: unknown, isError = false): RawJSONLMessage => ({
    uuid: `r-${id}`,
    type: 'user',
    parentUuid: `u-${id}`,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError && { is_error: true }) }],
    },
    timestamp: '2026-01-15T10:00:05Z',
  } as unknown as RawJSONLMessage);

  it('keeps the text of a text-block array result as the output', () => {
    const out = transformToHistoryMessages([
      toolUse('t1'),
      result('t1', [
        { type: 'text', text: 'Subagent report: all done.' },
        { type: 'text', text: 'agentId: abc123' },
      ]),
    ]);
    expect(out[0].toolResult).toMatchObject({ success: true, output: 'Subagent report: all done.\nagentId: abc123' });
  });

  it('keeps the reason of an array-form error result', () => {
    const out = transformToHistoryMessages([
      toolUse('t2'),
      result('t2', [{ type: 'text', text: '<tool_use_error>MCP server unreachable</tool_use_error>' }], true),
    ]);
    expect(out[0].toolResult).toMatchObject({ success: false, error: 'MCP server unreachable' });
  });
});

describe('#4 a queued_command whose prompt is a block array is not dropped', () => {
  it('renders the steered input as a user message', () => {
    const out = transformToHistoryMessages([
      { uuid: '1', type: 'user', message: { role: 'user', content: 'go' }, timestamp: '2026-01-15T10:00:00Z' },
      {
        uuid: '2',
        type: 'attachment',
        parentUuid: '1',
        attachment: { type: 'queued_command', prompt: [{ type: 'text', text: '*doc-out docs/architecture.md' }] },
        timestamp: '2026-01-15T10:00:05Z',
      },
    ]);
    expect(out.map((m) => [m.type, m.content])).toEqual([
      ['user', 'go'],
      ['user', '*doc-out docs/architecture.md'],
    ]);
  });

  it('renders an array-carried completion notification as its card', () => {
    const notification =
      '<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n' +
      '<status>completed</status>\n<summary>Build finished</summary>\n</task-notification>';
    const out = transformToHistoryMessages([
      {
        uuid: '2',
        type: 'attachment',
        attachment: { type: 'queued_command', prompt: [{ type: 'text', text: notification }] },
        timestamp: '2026-01-15T10:00:05Z',
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'task_notification', taskStatus: 'completed', taskToolUseId: 'toolu_1' });
  });
});

describe('#11 only a harness record that opens with a local-command tag is hidden', () => {
  it('keeps a user message that merely quotes the tag text', () => {
    const text = 'Why does the parser drop `<local-command-stdout>` records?';
    expect(cleanCommandTags(text)).toBe(text);
    expect(cleanCommandTags('see <local-command-caveat> in the log')).toBe('see <local-command-caveat> in the log');

    const out = transformToHistoryMessages([
      { uuid: '1', type: 'user', message: { role: 'user', content: text }, timestamp: '2026-01-15T10:00:00Z' },
      {
        uuid: '2',
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: `pasted log:\n<local-command-stdout>Compacted</local-command-stdout>` }] },
        timestamp: '2026-01-15T10:00:01Z',
      },
    ]);
    expect(out.map((m) => m.id)).toEqual(['1', '2']);
  });

  it('still hides the harness records themselves', () => {
    expect(cleanCommandTags('<local-command-stdout>Compacted</local-command-stdout>')).toBe('');
    expect(cleanCommandTags('\n<local-command-caveat>Caveat: generated by local commands</local-command-caveat>')).toBe('');
  });
});

describe('verify9 #13 a TaskUpdate the engine reports as failed reloads as a failed call', () => {
  const taskUpdate = (id: string): RawJSONLMessage => ({
    uuid: `u-${id}`,
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'TaskUpdate', input: { taskId: '99', status: 'completed' } }] },
    timestamp: '2026-11-04T10:00:00Z',
  });
  // The engine's real shape: the error as the block text, no is_error, success:false in the
  // line's structured result.
  const result = (id: string, content: string, toolUseResult: unknown): RawJSONLMessage => ({
    uuid: `r-${id}`,
    type: 'user',
    parentUuid: `u-${id}`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
    toolUseResult,
    timestamp: '2026-11-04T10:00:01Z',
  } as unknown as RawJSONLMessage);

  it('marks the result failed from the structured result', () => {
    const out = transformToHistoryMessages([
      taskUpdate('t1'),
      result('t1', 'Task not found', { success: false, taskId: '99', updatedFields: [], error: 'Task not found' }),
    ]);
    expect(out[0].toolResult).toMatchObject({ success: false, error: 'Task not found' });
  });

  it('keeps a successful update successful', () => {
    const out = transformToHistoryMessages([
      taskUpdate('t2'),
      result('t2', 'Updated task #99 status', { success: true, taskId: '99', updatedFields: ['status'] }),
    ]);
    expect(out[0].toolResult).toMatchObject({ success: true, output: 'Updated task #99 status' });
  });
});

describe('verify12 #15 the engine\'s model-switch record reloads as a model-switch notice', () => {
  // What the engine (2.1.310) writes on a live switch — and on a typed `/model <id>`.
  const switchRecords = (commandContent: unknown): RawJSONLMessage[] => [
    { uuid: 'u1', type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '2026-11-06T10:00:00Z' },
    { uuid: 'a1', parentUuid: 'u1', type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] }, timestamp: '2026-11-06T10:00:01Z' },
    {
      uuid: 'caveat', parentUuid: 'a1', type: 'user', isMeta: true, timestamp: '2026-11-06T10:00:02Z',
      message: { role: 'user', content: '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user.</local-command-caveat>' },
    },
    { uuid: 'cmd', parentUuid: 'caveat', type: 'user', message: { role: 'user', content: commandContent }, timestamp: '2026-11-06T10:00:02Z' },
    {
      uuid: 'out', parentUuid: 'cmd', type: 'user', timestamp: '2026-11-06T10:00:02Z',
      message: { role: 'user', content: '<local-command-stdout>Set model to `Sonnet 4.6 (1M context)`</local-command-stdout>' },
    },
    { uuid: 'u2', parentUuid: 'out', type: 'user', message: { role: 'user', content: 'next' }, timestamp: '2026-11-06T10:00:03Z' },
  ] as unknown as RawJSONLMessage[];
  const command = '<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>claude-sonnet-4-6[1m]</command-args>';

  it('shows no person message, one model-switch notice, and keeps the next turn linked to it', () => {
    for (const content of [command, [{ type: 'text', text: command }]]) {
      const out = transformToHistoryMessages(switchRecords(content));
      expect(out.filter((m) => m.type === 'user').map((m) => m.content)).toEqual(['hello', 'next']);
      const notices = out.filter((m) => m.subtype === 'engine-notice');
      expect(notices).toEqual([expect.objectContaining({ id: 'cmd', type: 'system', parentId: 'a1', notice: { kind: 'model_switch', model: 'claude-sonnet-4-6[1m]' } })]);
      expect(out.find((m) => m.id === 'u2')?.parentId).toBe('cmd');
    }
  });

  it('leaves other slash commands and the bare `/model` picker as they were', () => {
    expect(modelSwitchOfCommand('<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>')).toBeUndefined();
    expect(modelSwitchOfCommand('<command-message>model</command-message>\n<command-name>/model</command-name>\n<command-args></command-args>')).toBeUndefined();
    expect(modelSwitchOfCommand('<command-name>/models</command-name>\n<command-args>x</command-args>')).toBeUndefined();
    expect(modelSwitchOfCommand('please run <command-name>/model</command-name> <command-args>opus</command-args>')).toBeUndefined();
    expect(modelSwitchOfCommand('<command-message>model</command-message>\n<command-name>/model</command-name>\n<command-args> opus </command-args>')).toBe('opus');

    const out = transformToHistoryMessages(switchRecords('<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>'));
    expect(out.filter((m) => m.type === 'user').map((m) => m.content)).toEqual(['hello', '/compact', 'next']);
    expect(out.some((m) => m.subtype === 'engine-notice')).toBe(false);
  });
});
