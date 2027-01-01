import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  parseJSONLFile,
  parseTaskNotification,
  sortMessagesByParentUuid,
  transformToHistoryMessages,
} from '../historyParser.js';
import fs from 'fs/promises';
import { existsSync } from 'fs';
import type { RawJSONLMessage } from '@hammoc/shared';
import { buildHumanLanguageNote } from '../../utils/humanLanguageNote.js';

// Mock fs/promises and fs
vi.mock('fs/promises');
vi.mock('fs', () => ({
  existsSync: vi.fn(),
  createReadStream: vi.fn(),
}));
vi.mock('../sessionService.js', () => ({
  sessionService: {
    getProjectDir: vi.fn((slug: string) => `/mock/projects/${slug}`),
  },
}));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// Mock sharp (Story BS-11) — lets the PDF tests assert the thumbnail pipeline is
// skipped for document blocks; image lazy-backfill calls resolve harmlessly.
const mockSharpToFile = vi.fn().mockResolvedValue({});
const mockSharpResize = vi.fn().mockReturnValue({ toFile: mockSharpToFile });
vi.mock('sharp', () => ({
  default: vi.fn().mockImplementation(() => ({ resize: mockSharpResize })),
}));

import sharp from 'sharp';

const mockFs = vi.mocked(fs);
const mockExistsSync = vi.mocked(existsSync);
const mockSharp = vi.mocked(sharp);

/**
 * Serve `content` as the transcript file through the mocked `fs.open` handle.
 * `maxRead` caps the bytes one read returns, so a short read can split a line —
 * or a multibyte character — exactly where a chunk boundary would.
 */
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

describe('historyParser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: file exists
    mockExistsSync.mockReturnValue(true);
  });

  describe('parseJSONLFile', () => {
    it('parses valid JSONL content', async () => {
      const content = `{"uuid":"1","type":"user","message":{"role":"user","content":"Hello"},"timestamp":"2026-01-15T10:00:00Z"}
{"uuid":"2","type":"assistant","parentUuid":"1","message":{"role":"assistant","content":"Hi!"},"timestamp":"2026-01-15T10:00:05Z"}`;

      mockTranscript(content);

      const messages = await parseJSONLFile('/path/to/session.jsonl');

      expect(messages).toHaveLength(2);
      expect(messages[0].type).toBe('user');
      expect(messages[1].type).toBe('assistant');
      expect(messages[0].uuid).toBe('1');
      expect(messages[1].uuid).toBe('2');
    });

    it('skips invalid JSON lines and continues parsing', async () => {
      const content = `{"uuid":"1","type":"user","message":{"role":"user","content":"Hello"},"timestamp":"2026-01-15T10:00:00Z"}
invalid json line
{"uuid":"2","type":"assistant","parentUuid":"1","message":{"role":"assistant","content":"Hi!"},"timestamp":"2026-01-15T10:00:05Z"}`;

      mockTranscript(content);
      const messages = await parseJSONLFile('/path/to/session.jsonl');

      expect(messages).toHaveLength(2);
    });

    it('returns empty array for non-existent file', async () => {
      mockExistsSync.mockReturnValue(false);

      const messages = await parseJSONLFile('/path/to/nonexistent.jsonl');

      expect(messages).toEqual([]);
    });

    it('returns empty array for empty file', async () => {
      mockTranscript('');

      const messages = await parseJSONLFile('/path/to/empty.jsonl');

      expect(messages).toEqual([]);
    });

    it('handles file with only whitespace', async () => {
      mockTranscript('   \n\n   ');

      const messages = await parseJSONLFile('/path/to/whitespace.jsonl');

      expect(messages).toEqual([]);
    });

    it('reports each read as it happens (Story 66.4 — a join waiting on the parse reports progress)', async () => {
      const content = '{"uuid":"a","type":"user"}\n{"uuid":"b","type":"assistant","parentUuid":"a"}\n';
      mockTranscript(content, 7);
      const reads: number[] = [];

      const messages = await parseJSONLFile('/path/to/session.jsonl', (bytes) => reads.push(bytes));

      expect(messages.map((m) => m.uuid)).toEqual(['a', 'b']);
      expect(reads.length).toBe(Math.ceil(Buffer.byteLength(content) / 7));
      expect(reads.reduce((sum, n) => sum + n, 0)).toBe(Buffer.byteLength(content));
    });

    it('parses tool_use messages correctly', async () => {
      const content = `{"uuid":"1","type":"tool_use","toolName":"Read","toolInput":{"file_path":"/index.ts"},"timestamp":"2026-01-15T10:00:00Z"}`;

      mockTranscript(content);

      const messages = await parseJSONLFile('/path/to/session.jsonl');

      expect(messages).toHaveLength(1);
      expect(messages[0].type).toBe('tool_use');
      expect(messages[0].toolName).toBe('Read');
      expect(messages[0].toolInput).toEqual({ file_path: '/index.ts' });
    });

    it('parses tool_result messages correctly', async () => {
      const content = `{"uuid":"1","type":"tool_result","parentUuid":"0","result":"file content here","timestamp":"2026-01-15T10:00:00Z"}`;

      mockTranscript(content);

      const messages = await parseJSONLFile('/path/to/session.jsonl');

      expect(messages).toHaveLength(1);
      expect(messages[0].type).toBe('tool_result');
      expect(messages[0].result).toBe('file content here');
    });

    it('parses tool_result with error correctly', async () => {
      const content = `{"uuid":"1","type":"tool_result","parentUuid":"0","error":"File not found","timestamp":"2026-01-15T10:00:00Z"}`;

      mockTranscript(content);

      const messages = await parseJSONLFile('/path/to/session.jsonl');

      expect(messages).toHaveLength(1);
      expect(messages[0].error).toBe('File not found');
    });
  });

  describe('sortMessagesByParentUuid', () => {
    it('sorts messages in conversation order', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: '3', parentUuid: '2', type: 'assistant', timestamp: '2026-01-15T10:00:10Z' },
        { uuid: '1', type: 'user', timestamp: '2026-01-15T10:00:00Z' },
        { uuid: '2', parentUuid: '1', type: 'assistant', timestamp: '2026-01-15T10:00:05Z' },
      ];

      const sorted = sortMessagesByParentUuid(messages);

      expect(sorted[0].uuid).toBe('1');
      expect(sorted[1].uuid).toBe('2');
      expect(sorted[2].uuid).toBe('3');
    });

    it('handles multiple root messages', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: '2', type: 'user', timestamp: '2026-01-15T10:00:05Z' },
        { uuid: '1', type: 'user', timestamp: '2026-01-15T10:00:00Z' },
        { uuid: '3', parentUuid: '1', type: 'assistant', timestamp: '2026-01-15T10:00:10Z' },
      ];

      const sorted = sortMessagesByParentUuid(messages);

      // BFS: roots first (sorted by timestamp), then children
      expect(sorted[0].uuid).toBe('1'); // First root (earlier)
      expect(sorted[1].uuid).toBe('2'); // Second root (later)
      expect(sorted[2].uuid).toBe('3'); // Child of 1 (processed after parents in BFS)
    });

    it('handles empty array', () => {
      const sorted = sortMessagesByParentUuid([]);

      expect(sorted).toEqual([]);
    });

    it('handles single message', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: '1', type: 'user', timestamp: '2026-01-15T10:00:00Z' },
      ];

      const sorted = sortMessagesByParentUuid(messages);

      expect(sorted).toHaveLength(1);
      expect(sorted[0].uuid).toBe('1');
    });

    it('sorts children by timestamp when same parent', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: '1', type: 'user', timestamp: '2026-01-15T10:00:00Z' },
        { uuid: '3', parentUuid: '1', type: 'tool_use', timestamp: '2026-01-15T10:00:10Z' },
        { uuid: '2', parentUuid: '1', type: 'assistant', timestamp: '2026-01-15T10:00:05Z' },
      ];

      const sorted = sortMessagesByParentUuid(messages);

      expect(sorted[0].uuid).toBe('1');
      expect(sorted[1].uuid).toBe('2'); // Earlier child
      expect(sorted[2].uuid).toBe('3'); // Later child
    });

    it('handles deep nesting correctly', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: '4', parentUuid: '3', type: 'assistant', timestamp: '2026-01-15T10:00:15Z' },
        { uuid: '1', type: 'user', timestamp: '2026-01-15T10:00:00Z' },
        { uuid: '3', parentUuid: '2', type: 'tool_result', timestamp: '2026-01-15T10:00:11Z' },
        { uuid: '2', parentUuid: '1', type: 'tool_use', timestamp: '2026-01-15T10:00:10Z' },
      ];

      const sorted = sortMessagesByParentUuid(messages);

      expect(sorted[0].uuid).toBe('1');
      expect(sorted[1].uuid).toBe('2');
      expect(sorted[2].uuid).toBe('3');
      expect(sorted[3].uuid).toBe('4');
    });

    it('returns all messages from branched conversations (Story 25.2 Task 3.2)', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: 'msg-1', type: 'user', parentUuid: null, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'Hello' } },
        { uuid: 'msg-2', type: 'assistant', parentUuid: 'msg-1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] } },
        { uuid: 'msg-3', type: 'user', parentUuid: 'msg-2', timestamp: '2026-01-01T00:00:03Z', message: { role: 'user', content: 'Branch A' } },
        { uuid: 'msg-4', type: 'assistant', parentUuid: 'msg-3', timestamp: '2026-01-01T00:00:04Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Response A' }] } },
        { uuid: 'msg-5', type: 'user', parentUuid: 'msg-2', timestamp: '2026-01-01T00:00:05Z', message: { role: 'user', content: 'Branch B (edited)' } },
        { uuid: 'msg-6', type: 'assistant', parentUuid: 'msg-5', timestamp: '2026-01-01T00:00:06Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Response B' }] } },
      ];

      const sorted = sortMessagesByParentUuid(messages);

      // All 6 messages must be present (both branches included)
      expect(sorted).toHaveLength(6);
      const uuids = sorted.map((m) => m.uuid);
      expect(uuids).toContain('msg-3'); // Branch A
      expect(uuids).toContain('msg-4');
      expect(uuids).toContain('msg-5'); // Branch B
      expect(uuids).toContain('msg-6');
    });
  });

  describe('transformToHistoryMessages', () => {
    it('names the tool block on every tool card, including one that is the first piece of its record', () => {
      // Claude Code writes one content block per record, so a tool call is usually the
      // first piece and takes the bare record uuid as its id. A task notification's
      // <tool-use-id> must still find it — through toolUseId, not the message id.
      const messages: RawJSONLMessage[] = [
        { uuid: '1', type: 'user', message: { role: 'user', content: 'run it' }, timestamp: '2026-01-15T10:00:00Z' },
        {
          uuid: '2', type: 'assistant', parentUuid: '1', timestamp: '2026-01-15T10:00:01Z',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_alone', name: 'Bash', input: { command: 'ls' } }] },
        },
        {
          uuid: '3', type: 'assistant', parentUuid: '2', timestamp: '2026-01-15T10:00:02Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'and this' }, { type: 'tool_use', id: 'toolu_after', name: 'Bash', input: { command: 'pwd' } }] },
        },
      ];

      const tools = transformToHistoryMessages(messages).filter((m) => m.type === 'tool_use');

      expect(tools.map((m) => [m.id, m.toolUseId])).toEqual([['2', 'toolu_alone'], ['3-tool-toolu_after', 'toolu_after']]);
    });

    it('folds a run of API retries into one notice row in the chain', () => {
      const messages = [
        { uuid: '1', type: 'user', message: { role: 'user', content: 'go' }, timestamp: '2026-01-15T10:00:00Z' },
        { uuid: 'e1', type: 'system', subtype: 'api_error', parentUuid: '1', timestamp: '2026-01-15T10:00:01Z', retryAttempt: 1, maxRetries: 10, error: { formatted: 'Connection dropped (ECONNRESET)' } },
        { uuid: 'e2', type: 'system', subtype: 'api_error', parentUuid: 'e1', timestamp: '2026-01-15T10:00:02Z', retryAttempt: 2, maxRetries: 10, error: { message: 'Overloaded' } },
        { uuid: '2', type: 'assistant', parentUuid: 'e2', timestamp: '2026-01-15T10:00:03Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      ] as unknown as RawJSONLMessage[];

      const out = transformToHistoryMessages(messages);

      expect(out.map((m) => [m.id, m.type, m.parentId])).toEqual([['1', 'user', undefined], ['e1', 'system', '1'], ['2', 'assistant', 'e1']]);
      expect(out[1].notice).toEqual({ kind: 'api_retry', attempt: 2, maxRetries: 10, errors: ['Connection dropped (ECONNRESET)', 'Overloaded'] });
    });

    it('shows a refusal fallback once, where the fallback answer starts, with the wording of the later record', () => {
      const messages = [
        { uuid: '1', type: 'user', message: { role: 'user', content: 'go' }, timestamp: '2026-01-15T10:00:00Z' },
        { uuid: '2', type: 'assistant', parentUuid: '1', timestamp: '2026-01-15T10:00:01Z', message: { role: 'assistant', content: [{ type: 'fallback', from: { model: 'claude-fable-5' }, to: { model: 'claude-opus-4-8' } }] } },
        { uuid: '3', type: 'assistant', parentUuid: '2', timestamp: '2026-01-15T10:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
        { uuid: 's', type: 'system', subtype: 'model_refusal_fallback', parentUuid: '3', timestamp: '2026-01-15T10:00:03Z', content: 'Switched to Opus 4.8.', originalModel: 'claude-fable-5', fallbackModel: 'claude-opus-4-8' },
      ] as unknown as RawJSONLMessage[];

      const out = transformToHistoryMessages(messages);

      expect(out.map((m) => [m.id, m.type])).toEqual([['1', 'user'], ['2', 'system'], ['3', 'assistant']]);
      expect(out[1].notice).toEqual({ kind: 'model_fallback', fromModel: 'claude-fable-5', toModel: 'claude-opus-4-8', message: 'Switched to Opus 4.8.' });
    });

    it('carries the recorded AskUserQuestion answers beside the model-facing result text', () => {
      const q = { question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] };
      const messages: RawJSONLMessage[] = [
        { uuid: '1', type: 'user', message: { role: 'user', content: 'ask me' }, timestamp: '2026-01-15T10:00:00Z' },
        {
          uuid: '2', type: 'assistant', parentUuid: '1', timestamp: '2026-01-15T10:00:01Z',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: { questions: [q] } }] },
        },
        {
          uuid: '3', type: 'user', parentUuid: '2', timestamp: '2026-01-15T10:00:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'Your questions have been answered: "Which?"="A". You can now continue with these answers in mind.' }] },
          toolUseResult: { questions: [q], answers: { 'Which?': 'A' } },
        },
      ];

      const [tool] = transformToHistoryMessages(messages).filter((m) => m.type === 'tool_use');

      expect(tool.toolResult?.answers).toEqual({ 'Which?': 'A' });
      expect(tool.toolResult?.output).toContain('Your questions have been answered');
    });

    it('filters out init/system messages', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: '1', type: 'init', timestamp: '2026-01-15T10:00:00Z' },
        {
          uuid: '2',
          type: 'user',
          message: { role: 'user', content: 'Hello' },
          timestamp: '2026-01-15T10:00:01Z',
        },
        { uuid: '3', type: 'system', timestamp: '2026-01-15T10:00:02Z' },
        {
          uuid: '4',
          type: 'assistant',
          parentUuid: '2',
          message: { role: 'assistant', content: 'Hi!' },
          timestamp: '2026-01-15T10:00:03Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(2);
      expect(transformed[0].type).toBe('user');
      expect(transformed[1].type).toBe('assistant');
    });

    it('renders a queued_command attachment (mid-turn steer) as a user message, skips other attachments', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          message: { role: 'user', content: 'do the thing' },
          timestamp: '2026-01-15T10:00:00Z',
        },
        // The engine records an absorbed mid-turn steer as an attachment row,
        // never as a `user` row (queue-operation enqueue/remove bracket it).
        {
          uuid: '2',
          type: 'attachment',
          parentUuid: '1',
          attachment: { type: 'queued_command', prompt: 'actually, in English please' },
          timestamp: '2026-01-15T10:00:05Z',
        },
        // A non-steer attachment stays hidden and redirects its children.
        {
          uuid: '3',
          type: 'attachment',
          parentUuid: '2',
          attachment: { type: 'file', path: 'D:/x.txt' },
          timestamp: '2026-01-15T10:00:06Z',
        },
        {
          uuid: '4',
          type: 'assistant',
          parentUuid: '3',
          message: { role: 'assistant', content: 'Sure — switching to English.' },
          timestamp: '2026-01-15T10:00:07Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed.map((m) => m.type)).toEqual(['user', 'user', 'assistant']);
      expect(transformed[1]).toMatchObject({
        id: '2',
        type: 'user',
        content: 'actually, in English please',
        parentId: '1',
      });
      // The hidden attachment redirected the assistant's parent to the steer bubble.
      expect(transformed[2].parentId).toBe('2');
    });

    it('renders a queued_command attachment carrying a task-notification as a card, not a user bubble', () => {
      // Chain/queue injection records the SDK's background-task completion as
      // a queued_command attachment — the ONLY record of it in the active
      // branch (queue-operation rows have no uuid). It must paint the same
      // card the live stream did, never the raw XML as a typed message.
      const notification =
        '<task-notification>\n<task-id>b0gpc3x76</task-id>\n' +
        '<tool-use-id>toolu_016fwRdd1a3JgF2ey37HEr5M</tool-use-id>\n' +
        '<output-file>C:\\tmp\\tasks\\b0gpc3x76.output</output-file>\n' +
        '<status>completed</status>\n' +
        '<summary>Background command "Run tests" completed (exit code 0)</summary>\n' +
        '</task-notification>';
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          message: { role: 'user', content: 'run the tests in the background' },
          timestamp: '2026-01-15T10:00:00Z',
        },
        {
          uuid: '2',
          type: 'attachment',
          parentUuid: '1',
          attachment: { type: 'queued_command', prompt: notification },
          timestamp: '2026-01-15T10:00:05Z',
        },
        {
          uuid: '3',
          type: 'assistant',
          parentUuid: '2',
          message: { role: 'assistant', content: 'Tests passed.' },
          timestamp: '2026-01-15T10:00:07Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed.map((m) => m.type)).toEqual(['user', 'task_notification', 'assistant']);
      expect(transformed[1]).toMatchObject({
        id: '2',
        type: 'task_notification',
        taskStatus: 'completed',
        taskSummary: 'Background command "Run tests" completed (exit code 0)',
        taskToolUseId: 'toolu_016fwRdd1a3JgF2ey37HEr5M',
        parentId: '1',
      });
      expect(transformed[2].parentId).toBe('2');
    });

    it('merges tool_result into tool_use as single message', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'tool_use',
          toolName: 'Read',
          toolInput: { file_path: '/index.ts' },
          timestamp: '2026-01-15T10:00:00Z',
        },
        {
          uuid: '2',
          type: 'tool_result',
          parentUuid: '1',
          result: 'file content',
          timestamp: '2026-01-15T10:00:01Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].toolName).toBe('Read');
      expect(transformed[0].toolInput).toEqual({ file_path: '/index.ts' });
      expect(transformed[0].content).toBe('Calling Read');
      expect(transformed[0].toolResult?.success).toBe(true);
      expect(transformed[0].toolResult?.output).toBe('file content');
    });

    it('transforms user messages correctly', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          message: { role: 'user', content: 'Hello world' },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed[0].id).toBe('1');
      expect(transformed[0].type).toBe('user');
      expect(transformed[0].content).toBe('Hello world');
      expect(transformed[0].timestamp).toBe('2026-01-15T10:00:00Z');
    });

    it('transforms assistant messages correctly', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: { role: 'assistant', content: 'I can help you' },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed[0].id).toBe('1');
      expect(transformed[0].type).toBe('assistant');
      expect(transformed[0].content).toBe('I can help you');
    });

    it('handles tool_result with error', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'tool_result',
          parentUuid: '0',
          error: 'Permission denied',
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed[0].toolResult?.success).toBe(false);
      expect(transformed[0].toolResult?.error).toBe('Permission denied');
      expect(transformed[0].content).toBe('Permission denied');
    });

    it('filters out messages with missing content', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          timestamp: '2026-01-15T10:00:00Z',
          // message is undefined - should be filtered out
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(0);
    });

    it('handles empty array', () => {
      const transformed = transformToHistoryMessages([]);

      expect(transformed).toEqual([]);
    });

    it('filters out meta messages (expanded slash commands)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          timestamp: '2026-01-15T10:00:00Z',
          message: { role: 'user', content: '/sm' },
        },
        {
          uuid: '2',
          type: 'user',
          timestamp: '2026-01-15T10:00:01Z',
          message: { role: 'user', content: '# Expanded command content...' },
          isMeta: true,
        },
        {
          uuid: '3',
          type: 'assistant',
          timestamp: '2026-01-15T10:00:02Z',
          message: { role: 'assistant', content: 'Hello!' },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(2);
      expect(transformed[0].content).toBe('/sm');
      expect(transformed[1].content).toBe('Hello!');
    });

    it('cleans command tags from user messages', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'user',
            content:
              '<command-message>BMad:agents:sm</command-message>\n<command-name>/BMad:agents:sm</command-name>',
          },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].content).toBe('/BMad:agents:sm');
    });
  });

  describe('thinking block extraction (Story 7.4)', () => {
    it('extracts thinking field from assistant message with thinking block', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Let me think...', signature: 'sig123' },
              { type: 'text', text: 'Here is my answer.' },
            ],
          },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].thinking).toBe('Let me think...');
      expect(transformed[0].content).toBe('Here is my answer.');
    });

    it('preserves thinking field when thinking + tool_use coexist', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'I need to read a file.', signature: 'sig456' },
              { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/index.ts' } },
            ],
          },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].thinking).toBe('I need to read a file.');
      expect(transformed[0].type).toBe('tool_use');
      expect(transformed[0].toolName).toBe('Read');
    });

    it('preserves thinking-only turn (no text content, only thinking)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Deep thinking only...', signature: 'sig789' },
              { type: 'text', text: '(no content)' },
            ],
          },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].thinking).toBe('Deep thinking only...');
      expect(transformed[0].content).toBe('');
    });

    it('filters out messages without thinking and without content', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: '(no content)' },
            ],
          },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(0);
    });

    it('filters out interrupt-filler assistant message ("No response requested.")', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'No response requested.' }],
          },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(0);
    });

    it('filters interrupt filler given as plain string content', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: { role: 'assistant', content: 'No response requested.' },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(0);
    });

    it('redirects children across a filtered interrupt-filler message (tree stays connected)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', content: 'first question' },
          timestamp: '2026-01-15T10:00:00Z',
        },
        {
          uuid: 'a1',
          parentUuid: 'u1',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] },
          timestamp: '2026-01-15T10:00:01Z',
        },
        {
          uuid: 'u2',
          parentUuid: 'a1',
          type: 'user',
          message: { role: 'user', content: 'second question' },
          timestamp: '2026-01-15T10:00:02Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      // The filler turn is hidden, but the two user turns remain chained:
      // u2's parent resolves to u1 (the filler's parent), not an orphan root.
      expect(transformed.map((m) => m.id)).toEqual(['u1', 'u2']);
      expect(transformed[1].parentId).toBe('u1');
    });

    it('does not over-filter a normal short assistant reply', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Yes, that is correct.' }] },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].content).toBe('Yes, that is correct.');
    });

    it('an interrupt-marker user message ("[Request interrupted by user]") is no bubble — it restores the stop card (RU-03.1 v2 #31)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toEqual([{
        id: '1', type: 'system', subtype: 'abort', content: 'Response was interrupted.',
        timestamp: '2026-01-15T10:00:00Z', abortFromTranscript: true,
      }]);
    });

    it('an interrupt-marker user message given as a plain string (for tool use) restores the stop card too', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          message: { role: 'user', content: '[Request interrupted by user for tool use]' },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed.map((m) => [m.type, m.subtype])).toEqual([['system', 'abort']]);
    });

    it('filters the 0.3.310 engine\'s session-ended interrupt marker', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          message: { role: 'user', content: '[Request interrupted: the session ended before this agent finished. Nobody asked it to stop.]' },
          timestamp: '2026-10-24T10:00:00Z',
        },
      ];

      expect(transformToHistoryMessages(messages)).toHaveLength(0);
    });

    it('does NOT filter a user message that merely starts with the filler phrase (no prefix stripping)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'user',
          message: { role: 'user', content: 'No response requested. but this is a real follow-up question' },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      // Only an exact-match-after-trim is filler; a message that merely contains the
      // phrase stays intact so genuine quotes/questions are never mangled.
      expect(transformed).toHaveLength(1);
      expect(transformed[0].content).toBe('No response requested. but this is a real follow-up question');
    });

    describe('stop card restored from the stop marker (RU-03.1 v2 #31)', () => {
      const userRow = (uuid: string, parentUuid: string | null, content: unknown): RawJSONLMessage => ({
        uuid, parentUuid, type: 'user', message: { role: 'user', content }, timestamp: '2026-01-15T10:00:00Z',
      } as RawJSONLMessage);
      const assistantRow = (uuid: string, parentUuid: string, content: unknown[]): RawJSONLMessage => ({
        uuid, parentUuid, type: 'assistant', message: { role: 'assistant', content }, timestamp: '2026-01-15T10:00:00Z',
      } as RawJSONLMessage);
      const shape = (raw: RawJSONLMessage[]) => transformToHistoryMessages(raw).map((m) => (m.subtype === 'abort' ? 'STOP' : `${m.type}:${m.content}`));

      it('a partial answer then the marker → the partial answer, then one stop card', () => {
        expect(shape([
          userRow('u1', null, 'write a long story'),
          assistantRow('a1', 'u1', [{ type: 'text', text: 'Once upon' }]),
          userRow('m1', 'a1', [{ type: 'text', text: '[Request interrupted by user]' }]),
        ])).toEqual(['user:write a long story', 'assistant:Once upon', 'STOP']);
      });

      it('a denied tool: the marker in its own row, and in the same row as the tool result — one card each way', () => {
        const toolCall = assistantRow('a1', 'u1', [{ type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: 'x' } }]);
        const denied = { type: 'tool_result', tool_use_id: 'toolu_1', content: 'The user doesn\'t want to proceed with this tool use.', is_error: true };
        const separate = shape([
          userRow('u1', null, 'edit x'), toolCall,
          userRow('r1', 'a1', [denied]),
          userRow('m1', 'r1', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
        ]);
        const together = shape([
          userRow('u1', null, 'edit x'), toolCall,
          userRow('r1', 'a1', [denied, { type: 'text', text: '[Request interrupted by user for tool use]' }]),
        ]);
        expect(separate.filter((s) => s === 'STOP')).toHaveLength(1);
        expect(together.filter((s) => s === 'STOP')).toHaveLength(1);
        expect(together[together.length - 1]).toBe('STOP');
      });

      it('the empty-turn filler and the session-ended marker are not stops — no card', () => {
        expect(shape([
          userRow('u1', null, 'hi'),
          userRow('m1', 'u1', 'No response requested.'),
          userRow('m2', 'm1', '[Request interrupted: the session ended before this agent finished. Nobody asked it to stop.]'),
        ])).toEqual(['user:hi']);
      });

      it('two markers in one turn are one stop; the next person\'s turn gets its own card', () => {
        expect(shape([
          userRow('u1', null, 'one'),
          userRow('m1', 'u1', '[Request interrupted by user for tool use]'),
          userRow('m2', 'm1', '[Request interrupted by user]'),
          userRow('u2', 'm2', 'two'),
          userRow('m3', 'u2', '[Request interrupted by user]'),
        ])).toEqual(['user:one', 'STOP', 'user:two', 'STOP']);
      });

      it('a person quoting the marker inside a longer message stays a bubble', () => {
        expect(shape([
          userRow('u1', null, 'why do I see [Request interrupted by user] in the log?'),
        ])).toEqual(['user:why do I see [Request interrupted by user] in the log?']);
      });
    });

    it('redirects children across a filtered user interrupt-marker (tree stays connected)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'u1',
          parentUuid: null,
          type: 'user',
          message: { role: 'user', content: 'first question' },
          timestamp: '2026-01-15T10:00:00Z',
        },
        {
          uuid: 'int1',
          parentUuid: 'u1',
          type: 'user',
          message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
          timestamp: '2026-01-15T10:00:01Z',
        },
        {
          uuid: 'a1',
          parentUuid: 'int1',
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Continuing after interrupt' }] },
          timestamp: '2026-01-15T10:00:02Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      // The interrupt marker is no bubble but the stop card in its place (RU-03.1
      // v2 #31), and the chain stays connected through it.
      expect(transformed.map((m) => m.id)).toEqual(['u1', 'int1', 'a1']);
      expect(transformed[1]).toMatchObject({ type: 'system', subtype: 'abort', parentId: 'u1' });
      expect(transformed[2].parentId).toBe('int1');
    });

    it('does not set thinking field for assistant messages without thinking block', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: '1',
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Normal response' },
            ],
          },
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].thinking).toBeUndefined();
    });
  });

  describe('RawJSONLMessage type validation', () => {
    // Type guard function for testing
    function isValidRawJSONLMessage(obj: unknown): obj is RawJSONLMessage {
      if (typeof obj !== 'object' || obj === null) return false;
      const msg = obj as Record<string, unknown>;
      return (
        typeof msg.uuid === 'string' &&
        typeof msg.type === 'string' &&
        typeof msg.timestamp === 'string'
      );
    }

    it('validates required fields in user message', () => {
      const validUserMessage = {
        uuid: 'msg-1',
        type: 'user',
        message: { role: 'user', content: 'Hello' },
        timestamp: '2026-01-15T10:00:00Z',
      };

      expect(isValidRawJSONLMessage(validUserMessage)).toBe(true);
    });

    it('rejects messages with missing uuid', () => {
      const invalidMessage = {
        type: 'user',
        message: { role: 'user', content: 'Hello' },
        timestamp: '2026-01-15T10:00:00Z',
      };

      expect(isValidRawJSONLMessage(invalidMessage)).toBe(false);
    });

    it('rejects messages with missing type', () => {
      const invalidMessage = {
        uuid: 'msg-1',
        message: { role: 'user', content: 'Hello' },
        timestamp: '2026-01-15T10:00:00Z',
      };

      expect(isValidRawJSONLMessage(invalidMessage)).toBe(false);
    });

    it('rejects messages with missing timestamp', () => {
      const invalidMessage = {
        uuid: 'msg-1',
        type: 'user',
        message: { role: 'user', content: 'Hello' },
      };

      expect(isValidRawJSONLMessage(invalidMessage)).toBe(false);
    });

    it('rejects null', () => {
      expect(isValidRawJSONLMessage(null)).toBe(false);
    });

    it('rejects non-object', () => {
      expect(isValidRawJSONLMessage('string')).toBe(false);
      expect(isValidRawJSONLMessage(123)).toBe(false);
    });
  });

  describe('parentId mapping (Story 25.2)', () => {
    it('maps parentId for linear conversation messages', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: 'u1', type: 'user', timestamp: '2026-01-15T10:00:00Z', message: { role: 'user', content: 'Hello' } },
        { uuid: 'a1', type: 'assistant', parentUuid: 'u1', timestamp: '2026-01-15T10:00:01Z', message: { role: 'assistant', content: 'Hi!' } },
        { uuid: 'u2', type: 'user', parentUuid: 'a1', timestamp: '2026-01-15T10:00:02Z', message: { role: 'user', content: 'How are you?' } },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(3);
      expect(transformed[0].parentId).toBeUndefined(); // root user — no parentUuid
      expect(transformed[1].parentId).toBe('u1');
      expect(transformed[2].parentId).toBe('a1');
    });

    it('maps parentId for split assistant messages (array content)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'a1',
          type: 'assistant',
          parentUuid: 'u1',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Let me think...', signature: 'sig' },
              { type: 'text', text: 'Answer' },
              { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/test.ts' } },
            ],
          },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(2); // text + tool_use
      expect(transformed[0].parentId).toBe('u1');
      expect(transformed[1].parentId).toBe('u1');
    });

    it('maps parentId for thinking-only assistant messages', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'a1',
          type: 'assistant',
          parentUuid: 'u1',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Deep thinking only...', signature: 'sig' },
              { type: 'text', text: '(no content)' },
            ],
          },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].parentId).toBe('u1');
      expect(transformed[0].thinking).toBe('Deep thinking only...');
    });

    it('maps parentId for simple string assistant messages', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'a1',
          type: 'assistant',
          parentUuid: 'u1',
          timestamp: '2026-01-15T10:00:00Z',
          message: { role: 'assistant', content: 'Simple response' },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].parentId).toBe('u1');
    });

    it('maps parentId for user messages (array content with images)', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'u1',
          type: 'user',
          parentUuid: 'a0',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Check this' }],
          },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].parentId).toBe('a0');
    });

    it('maps parentId for simple string user messages', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'u1',
          type: 'user',
          parentUuid: 'a0',
          timestamp: '2026-01-15T10:00:00Z',
          message: { role: 'user', content: 'Hello again' },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].parentId).toBe('a0');
    });

    it('maps parentId for legacy inline tool_use messages', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: 'leg-1', type: 'user', parentUuid: null, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'Run a command' } },
        { uuid: 'leg-2', type: 'tool_use' as RawJSONLMessage['type'], parentUuid: 'leg-1', timestamp: '2026-01-01T00:00:02Z', toolName: 'Bash', toolInput: { command: 'echo hello' } },
        { uuid: 'leg-3', type: 'tool_result' as RawJSONLMessage['type'], parentUuid: 'leg-2', timestamp: '2026-01-01T00:00:03Z', result: 'hello' },
      ];

      const transformed = transformToHistoryMessages(messages);

      // tool_result merges into tool_use → 2 messages (user + tool_use)
      expect(transformed).toHaveLength(2);
      expect(transformed[0].type).toBe('user');
      expect(transformed[0].parentId).toBeUndefined(); // parentUuid: null → undefined
      expect(transformed[1].type).toBe('tool_use');
      expect(transformed[1].parentId).toBe('leg-1');
      expect(transformed[1].toolResult?.output).toBe('hello');
    });

    it('uses original uuid as id for first split fragment — text first (referential integrity)', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: 'u1', type: 'user', timestamp: '2026-01-15T10:00:00Z', message: { role: 'user', content: 'Hello' } },
        {
          uuid: 'a1',
          type: 'assistant',
          parentUuid: 'u1',
          timestamp: '2026-01-15T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Thinking...', signature: 'sig' },
              { type: 'text', text: 'Answer' },
              { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/test.ts' } },
            ],
          },
        },
        { uuid: 'u2', type: 'user', parentUuid: 'a1', timestamp: '2026-01-15T10:00:02Z', message: { role: 'user', content: 'Follow up' } },
      ];

      const transformed = transformToHistoryMessages(messages);
      const idSet = new Set(transformed.map((m) => m.id));

      // All IDs must be unique
      expect(idSet.size).toBe(transformed.length);

      // First split fragment of 'a1' must use original uuid
      expect(transformed[1].id).toBe('a1');

      // Every non-undefined parentId must resolve to an existing id
      for (const msg of transformed) {
        if (msg.parentId !== undefined) {
          expect(idSet.has(msg.parentId)).toBe(true);
        }
      }
    });

    it('uses original uuid as id for first split fragment — tool_use first', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'a1',
          type: 'assistant',
          parentUuid: 'u1',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'I need to read.', signature: 'sig' },
              { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/test.ts' } },
            ],
          },
        },
      ];

      const transformed = transformToHistoryMessages(messages);
      const idSet = new Set(transformed.map((m) => m.id));

      expect(idSet.size).toBe(transformed.length);
      expect(transformed[0].id).toBe('a1');
      expect(transformed[0].type).toBe('tool_use');
    });

    it('uses original uuid as id for thinking-only fragment', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'a1',
          type: 'assistant',
          parentUuid: 'u1',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'Deep thought only...', signature: 'sig' },
              { type: 'text', text: '(no content)' },
            ],
          },
        },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].id).toBe('a1');
      expect(transformed[0].thinking).toBe('Deep thought only...');
    });

    it('maps parentId for queue-operation task notifications', () => {
      const messages: RawJSONLMessage[] = [
        {
          uuid: 'qop-1',
          type: 'queue-operation',
          parentUuid: 'prev-msg',
          timestamp: '2026-03-10T10:00:00Z',
          operation: 'enqueue',
          content: '<task-notification>\n<task-id>abc</task-id>\n<status>completed</status>\n<summary>Done</summary>\n</task-notification>',
        } as unknown as RawJSONLMessage,
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(1);
      expect(transformed[0].parentId).toBe('prev-msg');
    });
  });

  describe('compact_boundary system messages (Story 25.2)', () => {
    it('transforms compact_boundary to system HistoryMessage', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: 'old-1', type: 'user', parentUuid: null, timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'Old message' } },
        { uuid: 'old-2', type: 'assistant', parentUuid: 'old-1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Old response' }] } },
        { uuid: 'cb-1', type: 'system', subtype: 'compact_boundary', parentUuid: null, content: 'Conversation compacted', timestamp: '2026-01-01T00:01:00Z' } as unknown as RawJSONLMessage,
        { uuid: 'sum-1', type: 'user', parentUuid: 'cb-1', timestamp: '2026-01-01T00:01:01Z', message: { role: 'user', content: 'This session is being continued...' } },
        { uuid: 'new-1', type: 'assistant', parentUuid: 'sum-1', timestamp: '2026-01-01T00:01:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Continuing...' }] } },
      ];

      const transformed = transformToHistoryMessages(messages);

      // 5 messages: old user, old assistant, compact_boundary, summary user, new assistant
      expect(transformed).toHaveLength(5);
      const systemMsg = transformed.find((m) => m.type === 'system');
      expect(systemMsg).toBeDefined();
      expect(systemMsg!.subtype).toBe('compact_boundary');
      expect(systemMsg!.content).toBe('Conversation compacted');
      expect(systemMsg!.parentId).toBeUndefined(); // parentUuid: null → undefined

      // Summary user message references compact_boundary as parent
      const summaryMsg = transformed.find((m) => m.id === 'sum-1');
      expect(summaryMsg!.parentId).toBe('cb-1');
    });

    it('skips non-compact_boundary system messages', () => {
      const messages: RawJSONLMessage[] = [
        { uuid: 's1', type: 'system', timestamp: '2026-01-15T10:00:00Z' },
      ];

      const transformed = transformToHistoryMessages(messages);

      expect(transformed).toHaveLength(0);
    });
  });

  describe('task notification parsing', () => {
    it('should convert task-notification user message (string content) to task_notification type', () => {
      const raw: RawJSONLMessage[] = [
        {
          uuid: 'task-notif-1',
          type: 'user',
          timestamp: '2026-03-10T10:00:00Z',
          message: {
            role: 'user',
            content: '<task-notification>\n<task-id>abc123</task-id>\n<status>completed</status>\n<summary>Background command "npm test" completed (exit code 0)</summary>\n</task-notification>\nRead the output file to retrieve the result: /tmp/abc123.output',
          },
        },
      ];

      const result = transformToHistoryMessages(raw);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('task_notification');
      expect(result[0].taskStatus).toBe('completed');
      expect(result[0].taskSummary).toBe('Background command "npm test" completed (exit code 0)');
    });

    it('should convert task-notification user message (array content) to task_notification type', () => {
      const raw: RawJSONLMessage[] = [
        {
          uuid: 'task-notif-2',
          type: 'user',
          timestamp: '2026-03-10T10:00:00Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'text' as const,
                text: '<task-notification>\n<task-id>def456</task-id>\n<status>failed</status>\n<summary>Agent "run tests" failed</summary>\n</task-notification>',
              },
            ],
          },
        },
      ];

      const result = transformToHistoryMessages(raw);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('task_notification');
      expect(result[0].taskStatus).toBe('failed');
      expect(result[0].taskSummary).toBe('Agent "run tests" failed');
    });

    it('should not convert regular user message containing task-notification text mid-content', () => {
      const raw: RawJSONLMessage[] = [
        {
          uuid: 'not-notif',
          type: 'user',
          timestamp: '2026-03-10T10:00:00Z',
          message: {
            role: 'user',
            content: 'Please fix the <task-notification> rendering issue',
          },
        },
      ];

      const result = transformToHistoryMessages(raw);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('user');
    });

    it('should convert queue-operation task-notification to task_notification type', () => {
      const raw: RawJSONLMessage[] = [
        {
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: '2026-03-10T10:00:00Z',
          content: '<task-notification>\n<task-id>b81fb64</task-id>\n<tool-use-id>toolu_01J8XtUkjm59mdWQun3p5ojo</tool-use-id>\n<output-file>/tmp/tasks/b81fb64.output</output-file>\n<status>completed</status>\n<summary>Background command "npm test" completed (exit code 0)</summary>\n</task-notification>\nRead the output file to retrieve the result: /tmp/tasks/b81fb64.output',
        } as unknown as RawJSONLMessage,
      ];

      const result = transformToHistoryMessages(raw);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('task_notification');
      expect(result[0].taskStatus).toBe('completed');
      expect(result[0].taskSummary).toBe('Background command "npm test" completed (exit code 0)');
      expect(result[0].taskToolUseId).toBe('toolu_01J8XtUkjm59mdWQun3p5ojo');
    });

    it('should handle stopped status', () => {
      const raw: RawJSONLMessage[] = [
        {
          uuid: 'task-stopped',
          type: 'user',
          timestamp: '2026-03-10T10:00:00Z',
          message: {
            role: 'user',
            content: '<task-notification>\n<task-id>ghi789</task-id>\n<status>stopped</status>\n<summary>Task was stopped by user</summary>\n</task-notification>',
          },
        },
      ];

      const result = transformToHistoryMessages(raw);

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('task_notification');
      expect(result[0].taskStatus).toBe('stopped');
    });

    // ── Story 47.4 (AC5): one rule, five real shapes ────────────────────────
    //
    // The five shapes below follow real session-JSONL records (structure only —
    // no prompt or output bodies are quoted). "The same conclusion on every
    // path" is asserted on three axes, because the parser decides only the
    // first one and each of the others is enforced somewhere else:
    //
    //   ① syntax   — is this a notification at all?            (parser, here)
    //   ②a history — does it render as a card, carrying what status?    (here)
    //   ②b live    — is a live segment emitted? Locked per PATH, because the
    //                paths differ on purpose: streamHandler and the poller keep
    //                a tool-use-id requirement (forgery surface, NOT arbitrary
    //                removal — that reason is gone), while the CLI drain never
    //                had one, so an id-less notification becomes a card on that
    //                path alone. See streamHandler.test.ts,
    //                backgroundTaskPoller.test.ts, cliChatEngine.test.ts.
    //   ②c export  — does it reach the Markdown export?  (sessionExportService.test.ts)
    //   ③ resolve  — does a pending task go away, and for shape (5) does the
    //                mere SIGHTING stay inert (re-broadcast anchor, follow-up
    //                grace clock, CLI turn-end branch)? (tracker / poller /
    //                streamHandler / cliChatEngine suites)
    //
    //   | shape                    | ① | ②a           | ③ |
    //   | (1) completed + id       | O | O completed  | O |
    //   | (2) killed + id          | O | O killed     | O |  ← every column was X before this story
    //   | (3) multi task-id, no id | O | O stopped    | X |
    //   | (4) no id + status       | O | O failed     | X |
    //   | (5) no id + no status    | O | X            | X |
    //
    // Shape (5) is the whole point of splitting syntax from semantics: it IS a
    // notification, and still nothing displays and nothing resolves. A Monitor
    // progress event is a progress report, not a completion — the parser should
    // not have to deny the first fact in order to get the second one right.
    // That asymmetry is the rule, not a defect.
    const AC5_SHAPES = [
      {
        name: '(1) completed + tool-use-id',
        text: '<task-notification>\n<task-id>task_a1</task-id>\n<tool-use-id>toolu_01A</tool-use-id>\n<output-file>/tmp/tasks/task_a1.output</output-file>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>\nRead the output file to retrieve the result: /tmp/tasks/task_a1.output',
        status: 'completed',
        toolUseId: 'toolu_01A',
        taskIds: ['task_a1'],
      },
      {
        name: '(2) killed + tool-use-id',
        text: '<task-notification>\n<task-id>task_k1</task-id>\n<tool-use-id>toolu_01K</tool-use-id>\n<output-file>/tmp/tasks/task_k1.output</output-file>\n<status>killed</status>\n<summary>Background command was killed</summary>\n</task-notification>',
        status: 'killed',
        toolUseId: 'toolu_01K',
        taskIds: ['task_k1'],
      },
      {
        name: '(3) multiple task-ids, no tool-use-id (boot-orphan summary)',
        text: '<task-notification>\n<task-id>task_o1</task-id>\n<task-id>task_o2</task-id>\n<task-id>__orphan_summary__:shell</task-id>\n<status>stopped</status>\n<summary>No completion record was found for 2 background agents from the previous session</summary>\n</task-notification>',
        status: 'stopped',
        toolUseId: undefined,
        taskIds: ['task_o1', 'task_o2', '__orphan_summary__:shell'],
      },
      {
        name: '(4) no tool-use-id, with status (boot orphan)',
        text: '<task-notification>\n<task-id>task_p1</task-id>\n<status>failed</status>\n<summary>Background agent was running when the previous Claude Code process exited</summary>\n</task-notification>',
        status: 'failed',
        toolUseId: undefined,
        taskIds: ['task_p1'],
      },
      {
        name: '(5) no tool-use-id, no status (Monitor progress event)',
        text: '<task-notification>\n<task-id>task_m1</task-id>\n<event>STEP: waiting for the daemon to come up</event>\n</task-notification>',
        status: undefined,
        toolUseId: undefined,
        taskIds: ['task_m1'],
      },
    ];

    it.each(AC5_SHAPES)('AC5 ① syntax — $name is recognized as a notification', ({ text, status, toolUseId, taskIds }) => {
      const notif = parseTaskNotification(text);

      expect(notif).not.toBeNull();
      expect(notif!.status).toBe(status);
      expect(notif!.toolUseId).toBe(toolUseId);
      // AC3: every task-id is exposed — reading only the first was a SILENT
      // truncation, and silence is what makes a future consumer inherit it.
      expect(notif!.taskIds).toEqual(taskIds);
      // …while the wire field keeps its "the first one" meaning, because it
      // rides `TaskNotificationData.taskId` as a required string.
      expect(notif!.taskId).toBe(taskIds[0]);
    });

    it.each(AC5_SHAPES)('AC5 ②a history — $name renders as a card, never as user speech (both record types)', ({ text, status }) => {
      for (const raw of [
        {
          uuid: 'ac5-user',
          type: 'user',
          timestamp: '2026-08-16T10:00:00Z',
          message: { role: 'user', content: text },
        } as unknown as RawJSONLMessage,
        {
          uuid: 'ac5-queueop',
          type: 'queue-operation',
          operation: 'enqueue',
          timestamp: '2026-08-16T10:00:00Z',
          content: text,
        } as unknown as RawJSONLMessage,
      ]) {
        const result = transformToHistoryMessages([raw]);

        expect(result).toHaveLength(1);
        expect(result[0].type).toBe('task_notification');
        // Shape (5) lands here with taskStatus === undefined ON PURPOSE: that is
        // the value the client's render branch reads to keep it off the screen,
        // and the same absence keeps it out of the export. "Not null" would not
        // have pinned that — the exact value is the contract.
        //
        // But note what this file CANNOT see (QA 47.4-DISPLAY-001): both
        // assertions here were also true while the message was rendering as an
        // assistant bubble, because the render branch fell through instead of
        // terminating. "Does not display" is a claim about the screen and is
        // asserted on the screen, in
        // `packages/client/src/pages/__tests__/ChatPage.taskNotification.test.tsx`.
        expect(result[0].taskStatus).toBe(status);
        // The defect this replaces: a rejected notification fell through to the
        // else branch and its raw XML was rendered as something the USER said.
        expect(result.some((m) => m.type === 'user')).toBe(false);
      }
    });

    it('AC5 ① — text without <task-id> is still not a notification (the one syntax signal)', () => {
      expect(parseTaskNotification('<task-notification>\n<status>completed</status>\n<summary>no task id</summary>\n</task-notification>')).toBeNull();
      // …and a user message that merely mentions the tag mid-sentence stays a
      // user message (the case above at "mid-content" covers the render side).
      expect(parseTaskNotification('Please fix the <task-notification> rendering issue')).toBeNull();
    });
  });

  describe('extractImages via transformToHistoryMessages (Story 27.2)', () => {
    it('returns ImageRef with URL instead of raw base64 data', () => {
      // existsSync returns false for the lazy backfill check
      mockExistsSync.mockReturnValue(false);
      // Mock fs.mkdir and fs.writeFile for lazy backfill (fire-and-forget)
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.writeFile.mockResolvedValue();

      const raw: RawJSONLMessage[] = [
        {
          uuid: 'u1',
          type: 'user',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Check this image' },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/png',
                  data: 'aGVsbG8=', // "hello" in base64
                },
              },
            ],
          },
        },
      ];

      const result = transformToHistoryMessages(raw, 'proj1', 'sess1');

      expect(result).toHaveLength(1);
      expect(result[0].images).toBeDefined();
      expect(result[0].images).toHaveLength(1);
      const img = result[0].images![0];
      // Should have URL, not data
      expect(img.url).toMatch(/^\/api\/projects\/proj1\/sessions\/sess1\/images\/[a-f0-9]{16}\.png$/);
      expect(img.mimeType).toBe('image/png');
      expect(img.name).toBe('image-1');
      // Should NOT have data field
      expect((img as Record<string, unknown>).data).toBeUndefined();
    });

    it('SHA-256 hash consistency: same base64 produces same URL', () => {
      mockExistsSync.mockReturnValue(true); // File already exists (no backfill)

      const base64Data = 'd29ybGQ='; // "world" in base64
      const makeRaw = (uuid: string): RawJSONLMessage => ({
        uuid,
        type: 'user',
        timestamp: '2026-01-15T10:00:00Z',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Image' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: base64Data },
            },
          ],
        },
      });

      const result1 = transformToHistoryMessages([makeRaw('u1')], 'proj1', 'sess1');
      const result2 = transformToHistoryMessages([makeRaw('u2')], 'proj1', 'sess1');

      expect(result1[0].images![0].url).toBe(result2[0].images![0].url);
    });

    it('returns no images when projectSlug/sessionId not provided', () => {
      const raw: RawJSONLMessage[] = [
        {
          uuid: 'u1',
          type: 'user',
          timestamp: '2026-01-15T10:00:00Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Image' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
              },
            ],
          },
        },
      ];

      // No projectSlug/sessionId — images should be undefined
      const result = transformToHistoryMessages(raw);
      expect(result).toHaveLength(1);
      expect(result[0].images).toBeUndefined();
    });
  });

  describe('extractImages — PDF document blocks (Story BS-11)', () => {
    const makeDocMessage = (uuid: string, title?: string): RawJSONLMessage => ({
      uuid,
      type: 'user',
      timestamp: '2026-07-11T10:00:00Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Check this PDF' },
          {
            type: 'document',
            source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
            ...(title !== undefined ? { title } : {}),
          },
        ],
      },
    });

    it('converts a document block to a URL-less ImageRef with mimeType application/pdf', () => {
      mockExistsSync.mockReturnValue(false); // would trigger backfill for images

      const result = transformToHistoryMessages([makeDocMessage('u1', 'spec.pdf')], 'proj1', 'sess1');

      expect(result).toHaveLength(1);
      expect(result[0].images).toHaveLength(1);
      const ref = result[0].images![0];
      expect(ref.url).toBe('');
      expect(ref.mimeType).toBe('application/pdf');
      expect(ref.name).toBe('spec.pdf');
      expect(ref.thumbnailUrl).toBeUndefined();
    });

    it('skips disk backfill and sharp entirely for document blocks', () => {
      mockExistsSync.mockReturnValue(false);
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.writeFile.mockResolvedValue();

      transformToHistoryMessages([makeDocMessage('u1', 'spec.pdf')], 'proj1', 'sess1');

      expect(mockFs.mkdir).not.toHaveBeenCalled();
      expect(mockFs.writeFile).not.toHaveBeenCalled();
      expect(mockSharp).not.toHaveBeenCalled();
    });

    it('falls back to pdf-N.pdf name when the document block has no title', () => {
      mockExistsSync.mockReturnValue(true);

      const result = transformToHistoryMessages([makeDocMessage('u1')], 'proj1', 'sess1');

      expect(result[0].images![0].name).toBe('pdf-1.pdf');
    });

    it('handles mixed image + document blocks preserving both refs', () => {
      mockExistsSync.mockReturnValue(true); // image file already on disk — no backfill

      const raw: RawJSONLMessage[] = [
        {
          uuid: 'u1',
          type: 'user',
          timestamp: '2026-07-11T10:00:00Z',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: 'Both attachments' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
              },
              {
                type: 'document',
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
                title: 'doc.pdf',
              },
            ],
          },
        },
      ];

      const result = transformToHistoryMessages(raw, 'proj1', 'sess1');

      expect(result[0].images).toHaveLength(2);
      expect(result[0].images![0].mimeType).toBe('image/png');
      expect(result[0].images![0].name).toBe('image-1');
      expect(result[0].images![0].url).not.toBe('');
      expect(result[0].images![1]).toEqual({ url: '', mimeType: 'application/pdf', name: 'doc.pdf' });
    });
  });

  /**
   * Story BS-16 v2 / UX-001 — reloaded messages must match what was on screen.
   *
   * On send, the saved-path note goes only to the engine; the bubble shows the
   * user's literal text plus a chip. But the SDK records the prompt it was given,
   * so the transcript has the inverse — note present, chip absent. These tests pin
   * the undo: strip the note, rebuild the chips from the paths it lists.
   */
  describe('text attachment saved-path note on replay (Story BS-16 / UX-001)', () => {
    const NOTE_ONE =
      '\n\n[Attached text file saved into the project — read it with the Read tool when needed:\n- /proj/.hammoc/uploads/notes.md]';

    const userMessage = (content: unknown): RawJSONLMessage[] => [
      {
        uuid: 'u1',
        type: 'user',
        timestamp: '2026-07-30T10:00:00Z',
        message: { role: 'user', content },
      } as RawJSONLMessage,
    ];

    it('strips the note from a plain-string prompt and rebuilds the chip', () => {
      // The common v2 shape: text-only attachment, so the attachment array is
      // emptied before the engine call and the SDK stores a bare string.
      const result = transformToHistoryMessages(userMessage(`분석해줘${NOTE_ONE}`), 'proj1', 'sess1');

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('분석해줘');
      expect(result[0].content).not.toContain('Read tool');
      expect(result[0].images).toEqual([{ url: '', mimeType: 'text/plain', name: 'notes.md' }]);
    });

    it('keeps an attachment-only message alive with empty text instead of dropping it', () => {
      // Nothing typed: after the strip there is no text left, and the old
      // "skip empty messages" guard would delete the message entirely — the
      // attachment would vanish from history. The chip has to hold it up.
      const result = transformToHistoryMessages(userMessage(NOTE_ONE.trim()), 'proj1', 'sess1');

      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('');
      expect(result[0].images).toHaveLength(1);
    });

    it('names each chip after the file that actually landed on disk', () => {
      // Collision suffixes and sanitized characters make the stored name differ
      // from what the user picked — the chip must show the real one.
      const note =
        '\n\n[Attached text files saved into the project — read them with the Read tool when needed:\n- D:\\proj\\.hammoc\\uploads\\snippet-1.py\n- /proj/.hammoc/uploads/a_b.txt]';

      const result = transformToHistoryMessages(userMessage(`둘 다 봐줘${note}`), 'proj1', 'sess1');

      expect(result[0].content).toBe('둘 다 봐줘');
      expect(result[0].images!.map((i) => i.name)).toEqual(['snippet-1.py', 'a_b.txt']);
    });

    it('merges rebuilt chips with real attachment blocks in the same message', () => {
      mockExistsSync.mockReturnValue(true); // image already on disk — no backfill

      const content = [
        { type: 'text', text: `같이 봐줘${NOTE_ONE}` },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
      ];

      const result = transformToHistoryMessages(userMessage(content), 'proj1', 'sess1');

      expect(result[0].content).toBe('같이 봐줘');
      expect(result[0].images).toHaveLength(2);
      expect(result[0].images![0].mimeType).toBe('image/png');
      expect(result[0].images![1]).toEqual({ url: '', mimeType: 'text/plain', name: 'notes.md' });
    });

    it('keeps a message of attachment blocks with no text block (RU-03.3 v2 #27)', () => {
      mockExistsSync.mockReturnValue(true); // image already on disk — no backfill

      const content = [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' }, title: 'report.pdf' },
      ];

      const result = transformToHistoryMessages(userMessage(content), 'proj1', 'sess1');

      expect(result).toHaveLength(1);
      expect(result[0].type).toBe('user');
      expect(result[0].content).toBe('');
      expect(result[0].images!.map((i) => i.mimeType)).toEqual(['image/png', 'application/pdf']);
    });

    it('leaves ordinary messages completely untouched', () => {
      const plain = 'no attachment here, just a message';

      const result = transformToHistoryMessages(userMessage(plain), 'proj1', 'sess1');

      expect(result[0].content).toBe(plain);
      expect(result[0].images).toBeUndefined();
    });

    // RU-10.2.2 v2 verify16 #31: a snippet send's engine copy also carries the person's
    // screen language; the transcript records it, so replay peels it off the same way.
    it('peels the screen-language line off a snippet send, string or block, with a note after it', () => {
      const LANG = buildHumanLanguageNote('ko');
      const asString = transformToHistoryMessages(userMessage(`Set up my backup.${LANG}`), 'proj1', 'sess1');
      expect(asString[0].content).toBe('Set up my backup.');

      const asBlock = transformToHistoryMessages(
        userMessage([{ type: 'text', text: `Set up my backup.${LANG}${NOTE_ONE}` }]), 'proj1', 'sess1');
      expect(asBlock[0].content).toBe('Set up my backup.');
      expect(asBlock[0].images).toEqual([{ url: '', mimeType: 'text/plain', name: 'notes.md' }]);
    });
  });
});
