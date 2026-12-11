import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StreamHandler, type StopSnapshotSource } from '../streamHandler.js';
import { BackgroundTaskTracker } from '../../utils/backgroundTaskTracker.js';
import {
  SDKMessageType,
  ContentBlockType,
  type StreamCallbacks,
  type ParsedInitMessage,
  type ParsedAssistantMessage,
  type ParsedUserMessage,
  type ParsedResultMessage,
  type ParsedStreamEventMessage,
} from '@hammoc/shared';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

// ===== Mock Data =====

const mockInitMessage = {
  type: 'init',
  session_id: 'session-123',
  model: 'claude-opus-4-5-20251101',
  cwd: '/path/to/project',
} as unknown as SDKMessage;

const mockAssistantTextMessage = {
  type: 'assistant',
  message: {
    content: [{ type: 'text', text: 'Hello, world!' }],
  },
} as unknown as SDKMessage;

const mockAssistantToolUseMessage = {
  type: 'assistant',
  message: {
    content: [
      {
        type: 'tool_use',
        id: 'tool-1',
        name: 'Read',
        input: { file_path: '/path/to/file.ts' },
      },
    ],
  },
} as unknown as SDKMessage;

const mockAssistantMixedMessage = {
  type: 'assistant',
  message: {
    content: [
      { type: 'text', text: 'Let me read the file.' },
      {
        type: 'tool_use',
        id: 'tool-2',
        name: 'Write',
        input: { file_path: '/path/to/new.ts', content: 'code' },
      },
    ],
  },
} as unknown as SDKMessage;

const mockToolResultMessage = {
  type: 'user',
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'tool-1',
        content: 'file contents here',
        is_error: false,
      },
    ],
  },
} as unknown as SDKMessage;

const mockToolResultErrorMessage = {
  type: 'user',
  message: {
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'tool-1',
        content: 'File not found',
        is_error: true,
      },
    ],
  },
} as unknown as SDKMessage;

const mockResultSuccessMessage = {
  type: 'result',
  subtype: 'success',
  result: 'Task completed successfully',
  session_id: 'session-123',
  uuid: 'msg-456',
  is_error: false,
  usage: {
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 30,
    cache_creation_input_tokens: 20,
  },
  total_cost_usd: 0.001,
  modelUsage: {
    'claude-opus-4-5-20251101': {
      contextWindow: 200000,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 30,
      cacheCreationInputTokens: 20,
      costUSD: 0.001,
      webSearchRequests: 0,
    },
  },
} as unknown as SDKMessage;

const mockResultErrorMessage = {
  type: 'result',
  subtype: 'error_max_turns',
  result: 'Something went wrong',
  session_id: 'session-123',
  uuid: 'msg-789',
  is_error: true,
  usage: {
    input_tokens: 180000,
    output_tokens: 200,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 10,
  },
  total_cost_usd: 0.05,
  modelUsage: {
    'claude-opus-4-5-20251101': {
      contextWindow: 200000,
      inputTokens: 180000,
      outputTokens: 200,
      cacheReadInputTokens: 50,
      cacheCreationInputTokens: 10,
      costUSD: 0.05,
      webSearchRequests: 0,
    },
  },
} as unknown as SDKMessage;

const mockSystemMessage = {
  type: 'system',
  message: 'System notification',
} as unknown as SDKMessage;

// ===== Helper Functions =====

async function* createMockGenerator(
  messages: SDKMessage[]
): AsyncGenerator<SDKMessage, void, unknown> {
  for (const message of messages) {
    yield message;
  }
}

async function* createErrorGenerator(
  messages: SDKMessage[],
  errorAfter: number
): AsyncGenerator<SDKMessage, void, unknown> {
  let count = 0;
  for (const message of messages) {
    if (count >= errorAfter) {
      throw new Error('Stream interrupted');
    }
    yield message;
    count++;
  }
}

// ===== Tests =====

describe('StreamHandler', () => {
  let handler: StreamHandler;

  beforeEach(() => {
    handler = new StreamHandler();
  });

  describe('getState', () => {
    it('should return initial state', () => {
      const state = handler.getState();
      expect(state.sessionId).toBeNull();
      expect(state.accumulatedText).toBe('');
      expect(state.isComplete).toBe(false);
      expect(state.pendingToolCalls.size).toBe(0);
      expect(state.completedToolCalls.size).toBe(0);
    });
  });

  describe('reset', () => {
    it('should reset state to initial values', () => {
      const state = handler.getState();
      state.sessionId = 'test';
      state.accumulatedText = 'some text';

      handler.reset();

      const newState = handler.getState();
      expect(newState.sessionId).toBeNull();
      expect(newState.accumulatedText).toBe('');
    });
  });

  describe('parseMessage', () => {
    describe('init message', () => {
      it('should parse init message correctly', () => {
        const parsed = handler.parseMessage(mockInitMessage);

        expect(parsed.type).toBe(SDKMessageType.INIT);
        const initMsg = parsed as ParsedInitMessage;
        expect(initMsg.sessionId).toBe('session-123');
        expect(initMsg.model).toBe('claude-opus-4-5-20251101');
        expect(initMsg.cwd).toBe('/path/to/project');
      });
    });

    describe('assistant message with text', () => {
      it('should parse text content block', () => {
        const parsed = handler.parseMessage(mockAssistantTextMessage);

        expect(parsed.type).toBe(SDKMessageType.ASSISTANT);
        const assistantMsg = parsed as ParsedAssistantMessage;
        expect(assistantMsg.contentBlocks).toHaveLength(1);
        expect(assistantMsg.contentBlocks[0].type).toBe(ContentBlockType.TEXT);
        if (assistantMsg.contentBlocks[0].type === ContentBlockType.TEXT) {
          expect(assistantMsg.contentBlocks[0].text).toBe('Hello, world!');
        }
      });
    });

    describe('assistant message with tool_use', () => {
      it('should parse tool_use content block', () => {
        const parsed = handler.parseMessage(mockAssistantToolUseMessage);

        expect(parsed.type).toBe(SDKMessageType.ASSISTANT);
        const assistantMsg = parsed as ParsedAssistantMessage;
        expect(assistantMsg.contentBlocks).toHaveLength(1);
        expect(assistantMsg.contentBlocks[0].type).toBe(ContentBlockType.TOOL_USE);
        if (assistantMsg.contentBlocks[0].type === ContentBlockType.TOOL_USE) {
          expect(assistantMsg.contentBlocks[0].id).toBe('tool-1');
          expect(assistantMsg.contentBlocks[0].name).toBe('Read');
          expect(assistantMsg.contentBlocks[0].input).toEqual({
            file_path: '/path/to/file.ts',
          });
        }
      });
    });

    describe('assistant message with mixed content', () => {
      it('should parse multiple content blocks', () => {
        const parsed = handler.parseMessage(mockAssistantMixedMessage);

        expect(parsed.type).toBe(SDKMessageType.ASSISTANT);
        const assistantMsg = parsed as ParsedAssistantMessage;
        expect(assistantMsg.contentBlocks).toHaveLength(2);
        expect(assistantMsg.contentBlocks[0].type).toBe(ContentBlockType.TEXT);
        expect(assistantMsg.contentBlocks[1].type).toBe(ContentBlockType.TOOL_USE);
      });
    });

    describe('user message with tool_result', () => {
      it('should parse successful tool_result', () => {
        const parsed = handler.parseMessage(mockToolResultMessage);

        expect(parsed.type).toBe(SDKMessageType.USER);
        const userMsg = parsed as ParsedUserMessage;
        expect(userMsg.contentBlocks).toHaveLength(1);
        expect(userMsg.contentBlocks[0].type).toBe(ContentBlockType.TOOL_RESULT);
        if (userMsg.contentBlocks[0].type === ContentBlockType.TOOL_RESULT) {
          expect(userMsg.contentBlocks[0].toolUseId).toBe('tool-1');
          expect(userMsg.contentBlocks[0].content).toBe('file contents here');
          expect(userMsg.contentBlocks[0].isError).toBe(false);
        }
      });

      it('should parse error tool_result', () => {
        const parsed = handler.parseMessage(mockToolResultErrorMessage);

        expect(parsed.type).toBe(SDKMessageType.USER);
        const userMsg = parsed as ParsedUserMessage;
        if (userMsg.contentBlocks[0].type === ContentBlockType.TOOL_RESULT) {
          expect(userMsg.contentBlocks[0].isError).toBe(true);
          expect(userMsg.contentBlocks[0].content).toBe('File not found');
        }
      });
    });

    describe('result message', () => {
      it('should parse success result message', () => {
        const parsed = handler.parseMessage(mockResultSuccessMessage);

        expect(parsed.type).toBe(SDKMessageType.RESULT);
        const resultMsg = parsed as ParsedResultMessage;
        expect(resultMsg.subtype).toBe('success');
        expect(resultMsg.sessionId).toBe('session-123');
        expect(resultMsg.uuid).toBe('msg-456');
        expect(resultMsg.isError).toBe(false);
        expect(resultMsg.usage).toEqual({
          inputTokens: 100,
          outputTokens: 50,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 20,
          totalCostUSD: 0.001,
          contextWindow: 200000,
          model: 'claude-opus-4-5-20251101',
        });
      });

      it('should parse error result message with usage', () => {
        const parsed = handler.parseMessage(mockResultErrorMessage);

        expect(parsed.type).toBe(SDKMessageType.RESULT);
        const resultMsg = parsed as ParsedResultMessage;
        expect(resultMsg.subtype).toBe('error_max_turns');
        expect(resultMsg.isError).toBe(true);
        expect(resultMsg.usage).toEqual({
          inputTokens: 180000,
          outputTokens: 200,
          cacheReadInputTokens: 50,
          cacheCreationInputTokens: 10,
          totalCostUSD: 0.05,
          contextWindow: 200000,
          model: 'claude-opus-4-5-20251101',
        });
      });

      it('should capture extended usage fields (cache tokens, contextWindow)', () => {
        const parsed = handler.parseMessage(mockResultSuccessMessage);
        const resultMsg = parsed as ParsedResultMessage;
        expect(resultMsg.usage?.cacheReadInputTokens).toBe(30);
        expect(resultMsg.usage?.cacheCreationInputTokens).toBe(20);
        expect(resultMsg.usage?.contextWindow).toBe(200000);
      });

      it('should select the largest contextWindow from multiple models', () => {
        const multiModelMessage = {
          type: 'result',
          subtype: 'success',
          result: 'done',
          session_id: 'session-123',
          uuid: 'msg-multi',
          is_error: false,
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          total_cost_usd: 0.01,
          modelUsage: {
            'claude-opus-4-5-20251101': { contextWindow: 200000, inputTokens: 80, outputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.008, webSearchRequests: 0 },
            'claude-haiku-3-5-20241022': { contextWindow: 100000, inputTokens: 20, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.002, webSearchRequests: 0 },
          },
        } as unknown as SDKMessage;

        const parsed = handler.parseMessage(multiModelMessage);
        const resultMsg = parsed as ParsedResultMessage;
        expect(resultMsg.usage?.contextWindow).toBe(200000);
      });

      it('should set contextWindow to 0 when modelUsage is missing', () => {
        const noModelUsageMessage = {
          type: 'result',
          subtype: 'success',
          result: 'done',
          session_id: 'session-123',
          uuid: 'msg-no-model',
          is_error: false,
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          total_cost_usd: 0.01,
        } as unknown as SDKMessage;

        const parsed = handler.parseMessage(noModelUsageMessage);
        const resultMsg = parsed as ParsedResultMessage;
        expect(resultMsg.usage?.contextWindow).toBe(0);
      });

      // The SDK reports the bare model id in modelUsage even when the query ran
      // with `[1m]`, so the StreamHandler is told up-front whether it's a 1M run.
      const makeResult = (modelKey: string, contextWindow: number) => ({
        type: 'result',
        subtype: 'success',
        result: 'done',
        session_id: 'session-123',
        uuid: 'msg-1m',
        is_error: false,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        total_cost_usd: 0.01,
        modelUsage: {
          [modelKey]: { contextWindow, inputTokens: 80, outputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.008, webSearchRequests: 0 },
        },
      } as unknown as SDKMessage);

      it('bumps an under-reported 200K window to 1M when constructed for a 1M run', () => {
        const oneMHandler = new StreamHandler(true);
        const parsed = oneMHandler.parseMessage(makeResult('claude-sonnet-4-6', 200000)) as ParsedResultMessage;
        expect(parsed.usage?.contextWindow).toBe(1_000_000);
      });

      // RU-01.1.2 v2 verify12 신규-A: the engine reports the answering model's window honestly
      // (2.1.310 — 1M with 1M on, 200K with it off). Sent at 1M and answered below it = 1M is
      // off by a source Hammoc does not read: the session learns it, the meter keeps 200K.
      it('learns "1M off" from the answering model\'s window instead of flooring it', async () => {
        const { isEngine1MContextDisabled } = await import('../../utils/engine1MContext.js');
        const answer = (sessionId: string) => ({
          type: 'assistant',
          parent_tool_use_id: null,
          session_id: sessionId,
          message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] },
        } as unknown as SDKMessage);
        const result = (sessionId: string, windows: Record<string, number>) => ({
          ...(makeResult('x', 0) as unknown as Record<string, unknown>),
          session_id: sessionId,
          modelUsage: Object.fromEntries(Object.entries(windows).map(([k, w]) => [k, { contextWindow: w, inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, webSearchRequests: 0 }])),
        } as unknown as SDKMessage);

        const off = new StreamHandler(true);
        off.parseMessage(answer('sh-1m-off'));
        const parsedOff = off.parseMessage(result('sh-1m-off', { 'claude-opus-5-5': 200_000 })) as ParsedResultMessage;
        expect(parsedOff.usage?.contextWindow).toBe(200_000);
        expect(isEngine1MContextDisabled(undefined, 'sh-1m-off')).toBe(true);

        // 1M on: the 1M answer stands, nothing learned — also when an earlier 200K model shares the table.
        const on = new StreamHandler(true);
        on.parseMessage(answer('sh-1m-on'));
        const parsedOn = on.parseMessage(result('sh-1m-on', { 'claude-sonnet-4-6': 200_000, 'claude-opus-5-5': 1_000_000 })) as ParsedResultMessage;
        expect(parsedOn.usage?.contextWindow).toBe(1_000_000);
        expect(isEngine1MContextDisabled(undefined, 'sh-1m-on')).toBe(false);

        // Not sent at 1M: a 200K answer is just the model's window.
        const bare = new StreamHandler(false);
        bare.parseMessage(answer('sh-bare'));
        bare.parseMessage(result('sh-bare', { 'claude-opus-5-5': 200_000 }));
        expect(isEngine1MContextDisabled(undefined, 'sh-bare')).toBe(false);
      });

      it('keeps the real 200K window for a non-1M run (Sonnet meter stays honest)', () => {
        const bareHandler = new StreamHandler(false);
        const parsed = bareHandler.parseMessage(makeResult('claude-sonnet-4-6', 200000)) as ParsedResultMessage;
        expect(parsed.usage?.contextWindow).toBe(200000);
      });

      it('reports the real model, not the `<synthetic>` placeholder that shares the table', () => {
        // A turn that ended on an engine-authored notice (usage limit, auth failure right
        // after an account switch) tallies it under the `<synthetic>` placeholder. Taking
        // the first key blindly put that marker in the model selector.
        const parsed = handler.parseMessage({
          type: 'result',
          subtype: 'success',
          result: 'done',
          session_id: 'session-123',
          uuid: 'msg-synthetic-mixed',
          is_error: false,
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          total_cost_usd: 0.01,
          modelUsage: {
            '<synthetic>': { contextWindow: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, webSearchRequests: 0 },
            'claude-opus-4-6': { contextWindow: 200000, inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01, webSearchRequests: 0 },
          },
        } as unknown as SDKMessage) as ParsedResultMessage;
        expect(parsed.usage?.model).toBe('claude-opus-4-6');
      });

      it('reports no model when two real models share the table (ambiguous — keep "Default")', () => {
        // The engine tallies its internal utility calls (title generation etc., typically
        // Haiku) into the same per-model table. Key order is insertion order, so picking
        // the first key showed "Haiku" as the active model after such turns. With more
        // than one real model the turn's main model is a guess — report none instead.
        const parsed = handler.parseMessage({
          type: 'result',
          subtype: 'success',
          result: 'done',
          session_id: 'session-123',
          uuid: 'msg-multi-real',
          is_error: false,
          usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          total_cost_usd: 0.01,
          modelUsage: {
            'claude-haiku-4-5-20251001': { contextWindow: 200000, inputTokens: 20, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.002, webSearchRequests: 0 },
            'claude-opus-4-6': { contextWindow: 200000, inputTokens: 80, outputTokens: 40, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.008, webSearchRequests: 0 },
          },
        } as unknown as SDKMessage) as ParsedResultMessage;
        expect(parsed.usage?.model).toBeUndefined();
      });

      it('reports no model when the placeholder is the only entry (client keeps the last real one)', () => {
        const parsed = handler.parseMessage({
          type: 'result',
          subtype: 'success',
          result: '',
          session_id: 'session-123',
          uuid: 'msg-synthetic-only',
          is_error: false,
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          total_cost_usd: 0,
          modelUsage: {
            '<synthetic>': { contextWindow: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, webSearchRequests: 0 },
          },
        } as unknown as SDKMessage) as ParsedResultMessage;
        expect(parsed.usage?.model).toBeUndefined();
      });
    });

    describe('system message', () => {
      it('should parse system message', () => {
        const parsed = handler.parseMessage(mockSystemMessage);
        expect(parsed.type).toBe(SDKMessageType.SYSTEM);
      });
    });

    describe('unknown message type', () => {
      it('should handle unknown message types gracefully', () => {
        const unknownMessage = {
          type: 'unknown_type',
          data: 'some data',
        } as unknown as SDKMessage;

        const parsed = handler.parseMessage(unknownMessage);
        expect(parsed.type).toBe(SDKMessageType.SYSTEM);
      });
    });
  });

  describe('thinking block handling (Story 7.4)', () => {
    describe('parseContentBlock - thinking', () => {
      it('should parse thinking block to ParsedThinkingBlock', () => {
        const thinkingMessage = {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'Let me analyze...', signature: 'sig-abc' },
              { type: 'text', text: 'Here is my answer.' },
            ],
          },
        } as unknown as SDKMessage;

        const parsed = handler.parseMessage(thinkingMessage);
        expect(parsed.type).toBe(SDKMessageType.ASSISTANT);
        const assistantMsg = parsed as ParsedAssistantMessage;
        expect(assistantMsg.contentBlocks).toHaveLength(2);
        expect(assistantMsg.contentBlocks[0].type).toBe(ContentBlockType.THINKING);
        if (assistantMsg.contentBlocks[0].type === ContentBlockType.THINKING) {
          expect(assistantMsg.contentBlocks[0].thinking).toBe('Let me analyze...');
          expect(assistantMsg.contentBlocks[0].signature).toBe('sig-abc');
        }
      });
    });

    describe('handleAssistant - onThinking callback', () => {
      it('should call onThinking for thinking blocks in assistant message', async () => {
        const callbacks: StreamCallbacks = {
          onThinking: vi.fn(),
          onTextChunk: vi.fn(),
          onComplete: vi.fn(),
        };

        const thinkingMessage = {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'Step 1: analyze...', signature: 'sig-1' },
              { type: 'text', text: 'My response' },
            ],
          },
        } as unknown as SDKMessage;

        const messages = [mockInitMessage, thinkingMessage, mockResultSuccessMessage];

        await handler.processStream(createMockGenerator(messages), callbacks);

        expect(callbacks.onThinking).toHaveBeenCalledWith('Step 1: analyze...');
        expect(callbacks.onTextChunk).toHaveBeenCalled();
      });

      it('should not call onThinking when receivedStreamThinkingDelta is true (dedup)', async () => {
        const callbacks: StreamCallbacks = {
          onThinking: vi.fn(),
          onComplete: vi.fn(),
        };

        // First send a stream event with thinking_delta (sets receivedStreamThinkingDelta = true)
        const thinkingDeltaEvent = {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'thinking_delta', thinking: 'Streamed thinking' },
          },
        } as unknown as SDKMessage;

        // Then full assistant message with same thinking (should be skipped)
        const thinkingMessage = {
          type: 'assistant',
          message: {
            content: [
              { type: 'thinking', thinking: 'Streamed thinking', signature: 'sig-2' },
              { type: 'text', text: 'Response' },
            ],
          },
        } as unknown as SDKMessage;

        const messages = [mockInitMessage, thinkingDeltaEvent, thinkingMessage, mockResultSuccessMessage];

        await handler.processStream(createMockGenerator(messages), callbacks);

        // onThinking should be called only once (from the stream event), not from the assistant message.
        // Delta-path calls carry the block-stable messageId as the 3rd arg (provisional stays unset).
        expect(callbacks.onThinking).toHaveBeenCalledTimes(1);
        expect(callbacks.onThinking).toHaveBeenCalledWith('Streamed thinking', undefined, expect.any(String));
      });
    });

    describe('parseStreamEventMessage - thinking_delta', () => {
      it('should extract thinkingDelta from thinking_delta event', () => {
        const thinkingDeltaEvent = {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'thinking_delta', thinking: 'partial thinking...' },
          },
        } as unknown as SDKMessage;

        const parsed = handler.parseMessage(thinkingDeltaEvent);
        expect(parsed.type).toBe(SDKMessageType.STREAM_EVENT);
        const streamMsg = parsed as ParsedStreamEventMessage;
        expect(streamMsg.thinkingDelta).toBe('partial thinking...');
      });
    });

    describe('handleStreamEvent - thinking delta processing', () => {
      it('should call onThinking when thinkingDelta is present in stream event', async () => {
        const callbacks: StreamCallbacks = {
          onThinking: vi.fn(),
          onComplete: vi.fn(),
        };

        const thinkingDeltaEvent = {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'thinking_delta', thinking: 'delta chunk' },
          },
        } as unknown as SDKMessage;

        const messages = [mockInitMessage, thinkingDeltaEvent, mockResultSuccessMessage];

        await handler.processStream(createMockGenerator(messages), callbacks);

        expect(callbacks.onThinking).toHaveBeenCalledWith('delta chunk', undefined, expect.any(String));
      });
    });
  });

  // Block-stable chunk ids: every delta of ONE text block must carry the SAME messageId so the
  // client can re-attach a delta to its block's segment when a tool/thinking card (e.g. a
  // background subagent's tool activity) interleaves mid-block. A fresh id per delta made that
  // split unrecoverable (assistant cards broke apart mid-sentence during background-agent turns).
  describe('handleStreamEvent - block-stable text messageId', () => {
    const textDelta = (text: string, index: number, parentToolUseId?: string) =>
      ({
        type: 'stream_event',
        ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
        event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
      }) as unknown as SDKMessage;

    const messageStart = (parentToolUseId?: string) =>
      ({
        type: 'stream_event',
        ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
        event: { type: 'message_start' },
      }) as unknown as SDKMessage;

    const collectChunkIds = async (messages: SDKMessage[]): Promise<string[]> => {
      const onTextChunk = vi.fn();
      await handler.processStream(
        createMockGenerator([mockInitMessage, ...messages, mockResultSuccessMessage]),
        { onTextChunk, onComplete: vi.fn() },
      );
      return onTextChunk.mock.calls.map((c) => (c[0] as { messageId: string }).messageId);
    };

    it('keeps ONE messageId across all deltas of the same text block', async () => {
      const ids = await collectChunkIds([
        messageStart(),
        textDelta('63', 1),
        textDelta('개 진실 파일', 1),
        textDelta(' + tree.md', 1),
      ]);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(1);
    });

    it('keeps the block messageId when a subagent tool event interleaves between deltas', async () => {
      const bgToolStart = {
        type: 'stream_event',
        parent_tool_use_id: 'toolu_parent_task',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_bg_read', name: 'Read' },
        },
      } as unknown as SDKMessage;
      const ids = await collectChunkIds([
        messageStart(),
        textDelta('first half', 1),
        bgToolStart,
        textDelta(' second half', 1),
      ]);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]);
    });

    it('mints a NEW messageId for a different block index within the same message', async () => {
      const ids = await collectChunkIds([
        messageStart(),
        textDelta('block one', 1),
        textDelta('block two', 3),
      ]);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
    });

    it('mints a NEW messageId after message_start even when the block index repeats', async () => {
      const ids = await collectChunkIds([
        messageStart(),
        textDelta('turn one', 1),
        messageStart(), // auto-resume follow-up / next API message in the same turn
        textDelta('turn two', 1),
      ]);
      expect(ids).toHaveLength(2);
      expect(ids[0]).not.toBe(ids[1]);
    });

    // The completion notice quotes lastMessage: the turn's last text block (the last bubble the
    // chat shows), while content keeps every block of the turn.
    it('reports the last text block as lastMessage and the whole turn as content', async () => {
      const response = await handler.processStream(
        createMockGenerator([
          mockInitMessage,
          messageStart(),
          textDelta('Let me check.', 0),
          messageStart(), // next API message, after a tool round-trip
          textDelta('All ', 0),
          textDelta('done.', 0),
          mockResultSuccessMessage,
        ]),
        { onComplete: vi.fn() },
      );
      expect(response.lastMessage).toBe('All done.');
      expect(response.content).toBe('Let me check.All done.');
    });

    it('does not let a sidechain message_start disturb the main-chain block id', async () => {
      const ids = await collectChunkIds([
        messageStart(),
        textDelta('main first', 1),
        messageStart('toolu_subagent'), // subagent stream event — must not advance the generation
        textDelta(' main second', 1),
      ]);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]);
    });

    // Thinking deltas share the same block-stable id contract (own key state — thinking and
    // text blocks never share an index, but an interleaved card must not split either kind).
    it('keeps ONE thinking messageId across deltas of the same block, and mints a new one per block/message', async () => {
      const thinkingDelta = (thinking: string, index: number) =>
        ({
          type: 'stream_event',
          event: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } },
        }) as unknown as SDKMessage;

      const onThinking = vi.fn();
      await handler.processStream(
        createMockGenerator([
          mockInitMessage,
          messageStart(),
          thinkingDelta('pondering', 0),
          thinkingDelta(' deeply', 0),
          messageStart(), // next API message — same index must get a NEW id
          thinkingDelta('fresh thought', 0),
          mockResultSuccessMessage,
        ]),
        { onThinking, onComplete: vi.fn() },
      );
      const ids = onThinking.mock.calls.map((c) => c[2] as string);
      expect(ids).toHaveLength(3);
      expect(ids[0]).toBe(ids[1]);
      expect(ids[2]).not.toBe(ids[0]);
    });
  });

  // Sidechain (subagent) assistant messages arrive on the parent stream as COMPLETED records
  // (probe-verified). Their text/thinking must NOT masquerade as main-chain output — outside
  // the delta-dedup window (background agent finishing before the turn's first main delta)
  // it rendered as a main assistant card and polluted accumulatedText. tool_use blocks stay
  // visible as live activity cards.
  describe('handleAssistant - sidechain (subagent) content filtering', () => {
    const sidechain = (content: unknown[]) =>
      ({
        type: 'assistant',
        parent_tool_use_id: 'toolu_parent_task',
        message: { content },
      }) as unknown as SDKMessage;

    it('does NOT emit sidechain assistant text as a main text chunk (tool_use card stays)', async () => {
      const onTextChunk = vi.fn();
      const onToolUse = vi.fn();
      await handler.processStream(
        createMockGenerator([
          mockInitMessage,
          sidechain([{ type: 'text', text: 'subagent internal prose' }]),
          sidechain([{ type: 'tool_use', id: 'toolu_bg', name: 'Read', input: { file_path: 't038.md' } }]),
          mockResultSuccessMessage,
        ]),
        { onTextChunk, onToolUse, onComplete: vi.fn() },
      );
      expect(onTextChunk).not.toHaveBeenCalled();
      expect(handler.getState().accumulatedText).toBe(''); // no main-content pollution
      expect(onToolUse).toHaveBeenCalledTimes(1); // activity card preserved
      expect(onToolUse).toHaveBeenCalledWith(expect.objectContaining({ name: 'Read' }));
    });

    it('does NOT emit sidechain thinking', async () => {
      const onThinking = vi.fn();
      await handler.processStream(
        createMockGenerator([
          mockInitMessage,
          sidechain([{ type: 'thinking', thinking: 'subagent reasoning', signature: 'sig' }]),
          mockResultSuccessMessage,
        ]),
        { onThinking, onComplete: vi.fn() },
      );
      expect(onThinking).not.toHaveBeenCalled();
    });

    it('still emits MAIN-chain assistant text when no deltas were received (fallback path intact)', async () => {
      const onTextChunk = vi.fn();
      await handler.processStream(
        createMockGenerator([mockInitMessage, mockAssistantTextMessage, mockResultSuccessMessage]),
        { onTextChunk, onComplete: vi.fn() },
      );
      expect(onTextChunk).toHaveBeenCalledTimes(1);
      expect(onTextChunk).toHaveBeenCalledWith(expect.objectContaining({ content: 'Hello, world!' }));
    });
  });

  describe('processStream', () => {
    it('hands API retries and refusal fallbacks to onEngineNotice', async () => {
      const onEngineNotice = vi.fn();
      const messages = [
        mockInitMessage,
        { type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 1000, error_status: 529, error: 'overloaded', uuid: 'r1', session_id: 'session-123' },
        {
          type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry',
          original_model: 'claude-fable-5', fallback_model: 'claude-opus-4-8', request_id: null,
          content: 'Switched to Opus 4.8.', uuid: 'f1', session_id: 'session-123',
        },
        mockResultSuccessMessage,
      ] as unknown as SDKMessage[];

      await handler.processStream(createMockGenerator(messages), { onEngineNotice });

      expect(onEngineNotice.mock.calls.map(([n]) => n)).toEqual([
        { kind: 'api_retry', attempt: 2, maxRetries: 10, errors: ['overloaded (529)'] },
        { kind: 'model_fallback', fromModel: 'claude-fable-5', toModel: 'claude-opus-4-8', message: 'Switched to Opus 4.8.' },
      ]);
    });

    describe('full stream flow', () => {
      it('should process init → assistant → result flow', async () => {
        const callbacks: StreamCallbacks = {
          onSessionInit: vi.fn(),
          onTextChunk: vi.fn(),
          onComplete: vi.fn(),
        };

        const messages = [
          mockInitMessage,
          mockAssistantTextMessage,
          mockResultSuccessMessage,
        ];

        const result = await handler.processStream(
          createMockGenerator(messages),
          callbacks
        );

        expect(callbacks.onSessionInit).toHaveBeenCalledWith('session-123', {
          model: 'claude-opus-4-5-20251101',
          cwd: '/path/to/project',
        });
        expect(callbacks.onTextChunk).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: 'session-123',
            content: 'Hello, world!',
            done: false,
          })
        );
        expect(callbacks.onComplete).toHaveBeenCalled();
        expect(result.done).toBe(true);
        expect(result.sessionId).toBe('session-123');
      });

      it('should process tool_use → tool_result flow', async () => {
        const callbacks: StreamCallbacks = {
          onSessionInit: vi.fn(),
          onToolUse: vi.fn(),
          onToolResult: vi.fn(),
          onComplete: vi.fn(),
        };

        const messages = [
          mockInitMessage,
          mockAssistantToolUseMessage,
          mockToolResultMessage,
          mockResultSuccessMessage,
        ];

        await handler.processStream(createMockGenerator(messages), callbacks);

        expect(callbacks.onToolUse).toHaveBeenCalledWith(
          expect.objectContaining({
            id: 'tool-1',
            name: 'Read',
            status: 'pending',
          })
        );
        expect(callbacks.onToolResult).toHaveBeenCalledWith('tool-1', {
          success: true,
          output: 'file contents here',
          error: undefined,
        });
      });

      it('should accumulate text from multiple messages', async () => {
        const callbacks: StreamCallbacks = {
          onTextChunk: vi.fn(),
          onComplete: vi.fn(),
        };

        const message1 = {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'First ' }] },
        } as unknown as SDKMessage;

        const message2 = {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Second' }] },
        } as unknown as SDKMessage;

        const messages = [mockInitMessage, message1, message2, mockResultSuccessMessage];

        const result = await handler.processStream(
          createMockGenerator(messages),
          callbacks
        );

        expect(callbacks.onTextChunk).toHaveBeenCalledTimes(2);
        expect(result.content).toBe('First Second');
        expect(result.lastMessage).toBe('Second');
      });

      it('should track tool calls from pending to completed', async () => {
        const callbacks: StreamCallbacks = {};

        const messages = [
          mockInitMessage,
          mockAssistantToolUseMessage,
          mockToolResultMessage,
          mockResultSuccessMessage,
        ];

        await handler.processStream(createMockGenerator(messages), callbacks);

        const state = handler.getState();
        expect(state.pendingToolCalls.size).toBe(0);
        expect(state.completedToolCalls.size).toBe(1);
        expect(state.completedToolCalls.get('tool-1')?.status).toBe('completed');
      });
    });

    describe('error handling', () => {
      it('should call onError when stream throws', async () => {
        const callbacks: StreamCallbacks = {
          onError: vi.fn(),
        };

        const messages = [mockInitMessage, mockAssistantTextMessage];

        await expect(
          handler.processStream(createErrorGenerator(messages, 1), callbacks)
        ).rejects.toThrow('Stream interrupted');

        expect(callbacks.onError).toHaveBeenCalledWith(expect.any(Error));
      });

      it('should handle error result message', async () => {
        const callbacks: StreamCallbacks = {
          onComplete: vi.fn(),
        };

        const messages = [mockInitMessage, mockResultErrorMessage];

        const result = await handler.processStream(
          createMockGenerator(messages),
          callbacks
        );

        expect(result.isError).toBe(true);
        expect(callbacks.onComplete).toHaveBeenCalledWith(
          expect.objectContaining({
            isError: true,
          })
        );
      });

      it('should cleanup resources after error', async () => {
        const callbacks: StreamCallbacks = {};

        // Add a pending tool call first
        const messages = [mockInitMessage, mockAssistantToolUseMessage];

        try {
          await handler.processStream(createErrorGenerator(messages, 2), callbacks);
        } catch {
          // Expected error
        }

        const state = handler.getState();
        expect(state.pendingToolCalls.size).toBe(0);
      });
    });

    describe('edge cases', () => {
      it('should handle empty content blocks', async () => {
        const callbacks: StreamCallbacks = {
          onTextChunk: vi.fn(),
        };

        const emptyMessage = {
          type: 'assistant',
          message: { content: [] },
        } as unknown as SDKMessage;

        const messages = [mockInitMessage, emptyMessage, mockResultSuccessMessage];

        await handler.processStream(createMockGenerator(messages), callbacks);

        expect(callbacks.onTextChunk).not.toHaveBeenCalled();
      });

      it('should handle unknown content block types', async () => {
        const callbacks: StreamCallbacks = {
          onTextChunk: vi.fn(),
        };

        const unknownBlockMessage = {
          type: 'assistant',
          message: {
            content: [
              { type: 'unknown_block', data: 'test' },
              { type: 'text', text: 'Valid text' },
            ],
          },
        } as unknown as SDKMessage;

        const messages = [mockInitMessage, unknownBlockMessage, mockResultSuccessMessage];

        await handler.processStream(createMockGenerator(messages), callbacks);

        // Should only call for the valid text block
        expect(callbacks.onTextChunk).toHaveBeenCalledTimes(1);
      });

      it('should handle tool_result without matching tool_use', async () => {
        const callbacks: StreamCallbacks = {
          onToolResult: vi.fn(),
        };

        const orphanToolResult = {
          type: 'user',
          message: {
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'nonexistent-tool',
                content: 'result',
                is_error: false,
              },
            ],
          },
        } as unknown as SDKMessage;

        const messages = [mockInitMessage, orphanToolResult, mockResultSuccessMessage];

        // Should not throw
        await handler.processStream(createMockGenerator(messages), callbacks);

        expect(callbacks.onToolResult).toHaveBeenCalled();
      });

      it('should handle tool_result with is_error true', async () => {
        const callbacks: StreamCallbacks = {
          onToolUse: vi.fn(),
          onToolResult: vi.fn(),
        };

        const messages = [
          mockInitMessage,
          mockAssistantToolUseMessage,
          mockToolResultErrorMessage,
          mockResultSuccessMessage,
        ];

        await handler.processStream(createMockGenerator(messages), callbacks);

        expect(callbacks.onToolResult).toHaveBeenCalledWith('tool-1', {
          success: false,
          output: undefined,
          error: 'File not found',
        });
      });

      it('should handle system messages without error', async () => {
        const callbacks: StreamCallbacks = {
          onComplete: vi.fn(),
        };

        const messages = [
          mockInitMessage,
          mockSystemMessage,
          mockResultSuccessMessage,
        ];

        await handler.processStream(createMockGenerator(messages), callbacks);

        expect(callbacks.onComplete).toHaveBeenCalled();
      });

      it('should use contextWindow=0 before first result (indicator hidden until accurate)', async () => {
        const callbacks: StreamCallbacks = {
          onSessionInit: vi.fn(),
          onContextEstimate: vi.fn(),
          onAssistantUsage: vi.fn(),
          onToolUse: vi.fn(),
          onToolResult: vi.fn(),
          onComplete: vi.fn(),
        };

        // Assistant message with usage so estimatedContextTokens > 0
        // parent_tool_use_id: null marks this as main-chain (required for usage tracking)
        const assistantWithUsage = {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            content: [
              { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/path/to/file.ts' } },
            ],
            usage: { input_tokens: 5000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          },
        } as unknown as SDKMessage;

        const messages = [
          mockInitMessage,
          assistantWithUsage,
          // Tool result triggers onContextEstimate (requires estimatedContextTokens > 0)
          mockToolResultMessage,
          mockResultSuccessMessage,
        ];

        await handler.processStream(createMockGenerator(messages), callbacks);

        // Before result, contextWindow should be 0 (indicator won't render)
        expect((callbacks.onContextEstimate as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
        const [, contextWindow] = (callbacks.onContextEstimate as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(contextWindow).toBe(0);
      });

      it('should reset contextWindow to 0 on new init after prior session had non-zero value', async () => {
        const callbacks: StreamCallbacks = {
          onSessionInit: vi.fn(),
          onContextEstimate: vi.fn(),
          onToolUse: vi.fn(),
          onToolResult: vi.fn(),
          onAssistantUsage: vi.fn(),
          onComplete: vi.fn(),
        };

        const assistantWithUsage = {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            content: [
              { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: '/path/to/file.ts' } },
            ],
            usage: { input_tokens: 5000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          },
        } as unknown as SDKMessage;

        // First session — result sets contextWindow to 200000
        const firstSession = [
          mockInitMessage,
          assistantWithUsage,
          mockToolResultMessage,
          mockResultSuccessMessage, // modelUsage has contextWindow: 200000
        ];
        await handler.processStream(createMockGenerator(firstSession), callbacks);

        // Reset handler for second session (simulates new query)
        handler.reset();
        (callbacks.onContextEstimate as ReturnType<typeof vi.fn>).mockClear();

        // Second session — context estimate before result should be 0 (not leaked 200000)
        const secondSession = [
          mockInitMessage,
          assistantWithUsage,
          mockToolResultMessage,
          mockResultSuccessMessage,
        ];
        await handler.processStream(createMockGenerator(secondSession), callbacks);

        expect((callbacks.onContextEstimate as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(0);
        const [, contextWindow] = (callbacks.onContextEstimate as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(contextWindow).toBe(0);
      });

      // RU-01.1.1 v2 #25: a manual /compact boundary must not leave the
      // pre-compact size as the running estimate — every main-chain user message
      // after it (the summary) re-emitted it and refilled the dropped ring.
      describe('compact boundary and the running estimate (RU-01.1.1 v2 #25)', () => {
        const assistantWithUsage = {
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            content: [{ type: 'text', text: 'working' }],
            usage: { input_tokens: 5000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          },
        } as unknown as SDKMessage;
        const boundary = (trigger: 'manual' | 'auto') => ({
          type: 'system',
          subtype: 'compact_boundary',
          compact_metadata: { trigger, pre_tokens: 26017 },
        }) as unknown as SDKMessage;
        const summaryText = {
          type: 'user',
          parent_tool_use_id: null,
          message: { content: [{ type: 'text', text: 'This session is being continued from a previous conversation…' }] },
        } as unknown as SDKMessage;
        const toolResult = { ...mockToolResultMessage, parent_tool_use_id: null } as unknown as SDKMessage;

        const run = async (trigger: 'manual' | 'auto', after: SDKMessage) => {
          const callbacks: StreamCallbacks = {
            onContextEstimate: vi.fn(),
            onCompact: vi.fn(),
            onComplete: vi.fn(),
          };
          await handler.processStream(
            createMockGenerator([mockInitMessage, assistantWithUsage, boundary(trigger), after]),
            callbacks,
          );
          return callbacks;
        };

        it.each([
          ['a summary text message', summaryText],
          ['a tool result', toolResult],
        ])('after a MANUAL boundary, %s emits no context:estimate', async (_label, after) => {
          const callbacks = await run('manual', after);
          expect(callbacks.onCompact).toHaveBeenCalledWith({ trigger: 'manual', preTokens: 26017 });
          expect(callbacks.onContextEstimate).not.toHaveBeenCalled();
        });

        it('after an AUTO boundary, the estimate still syncs to preTokens', async () => {
          const callbacks = await run('auto', summaryText);
          expect(callbacks.onContextEstimate).toHaveBeenCalledWith(26017, 0);
        });

        it('after an AUTO boundary, a tool result grows the estimate from preTokens', async () => {
          const callbacks = await run('auto', toolResult);
          expect(callbacks.onContextEstimate).toHaveBeenCalledWith(
            26017 + Math.ceil('file contents here'.length / 4),
            0,
          );
        });
      });
    });
  });
});

describe('StreamHandler background hold (turn boundary = Stop hook background_tasks[])', () => {
  const followUpTextMessage = {
    type: 'assistant',
    message: { content: [{ type: 'text', text: ' follow-up summary' }] },
  } as unknown as SDKMessage;

  const finalResultMessage = {
    ...(mockResultSuccessMessage as unknown as Record<string, unknown>),
    uuid: 'msg-final',
  } as unknown as SDKMessage;

  /**
   * Mock the engine's Stop-hook source (Story 38.2). Each `consumeMainStopSnapshot`
   * call dequeues the next queued snapshot — modeling "each turn-ending result has
   * its own main Stop already in the ledger". `undefined` entries model the Stop
   * not having landed yet (drives the bounded micro-grace).
   */
  function mockStopSource(
    queue: Array<{ hadInFlight: boolean; count: number } | undefined>,
  ): StopSnapshotSource & { calls: number } {
    let i = 0;
    return {
      calls: 0,
      consumeMainStopSnapshot() {
        this.calls++;
        const s = queue[i++];
        if (!s) return undefined;
        return { hadInFlight: s.hadInFlight, backgroundTasks: new Array(s.count).fill(0) };
      },
    };
  }

  it('holds across an intermediate result and completes at the follow-up result', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const onBackgroundState = vi.fn();
    // 1st result → in flight (hold); 2nd (follow-up) result → empty (final).
    const stopSource = mockStopSource([
      { hadInFlight: true, count: 1 },
      { hadInFlight: false, count: 0 },
    ]);
    const gen = createMockGenerator([
      mockAssistantTextMessage,
      mockResultSuccessMessage, // in flight → intermediate, must NOT complete here
      followUpTextMessage,      // auto-resume follow-up
      finalResultMessage,       // empty → final
    ]);

    const response = await handler.processStream(gen, { onComplete, onBackgroundState }, { stopSource });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');
    expect(response.content).toContain('Hello, world!');
    expect(response.content).toContain('follow-up summary');
    expect(response.lastMessage).toBe(' follow-up summary');
    // Amber card: on at the intermediate result, off at the final.
    expect(onBackgroundState).toHaveBeenNthCalledWith(1, { waiting: true, pendingCount: 1, waitingElapsedMs: 0 });
    expect(onBackgroundState).toHaveBeenNthCalledWith(2, { waiting: false, pendingCount: 0 });
  });

  it('ends at the first result when nothing is in flight (fast path)', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const stopSource = mockStopSource([{ hadInFlight: false, count: 0 }]);
    const gen = createMockGenerator([
      mockAssistantTextMessage,
      mockResultSuccessMessage,
      followUpTextMessage, // must never be consumed
    ]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(response.content).not.toContain('follow-up');
  });

  it('ends at the first result when there is no Stop source (unit/no-bridge path)', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const gen = createMockGenerator([
      mockAssistantTextMessage,
      mockResultSuccessMessage,
      followUpTextMessage, // must never be consumed
    ]);

    const response = await handler.processStream(gen, { onComplete });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
  });

  it('treats an error result as final without consulting the Stop source', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
    const gen = createMockGenerator([mockResultErrorMessage]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(true);
    expect(stopSource.calls).toBe(0); // error short-circuits before the source
  });

  it('waits a bounded micro-grace for a main Stop that lands just after the result (no 45s grace)', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    // The Stop has not landed on the first consume; it appears on a later poll.
    const stopSource = mockStopSource([undefined, undefined, { hadInFlight: false, count: 0 }]);
    const gen = createMockGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource, stopSnapshotGraceMs: 200 });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(stopSource.calls).toBeGreaterThan(1); // polled past the first undefined
  });

  it('ends the turn if no main Stop ever arrives within the micro-grace (crash → poller net)', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const stopSource = mockStopSource([undefined]); // Stop never lands
    const gen = createMockGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource, stopSnapshotGraceMs: 60 });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.done).toBe(true);
    expect(response.id).toBe('msg-456');
  });

  it('completes with the last result when the generator ends mid-hold (engine death)', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    // Intermediate result holds; generator then ends with no follow-up (crash).
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
    const gen = createMockGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource });

    expect(onComplete).toHaveBeenCalledTimes(1); // post-loop fallback, exactly once
    expect(response.done).toBe(true);
    expect(response.id).toBe('msg-456');
  });
});

describe('StreamHandler dual gate (queued-notification window, 2026-07-12 fix)', () => {
  // The production shape: the LAST background task completed while a generation
  // was still running, so at that generation's result the Stop ledger is ALREADY
  // empty — but the tracker still holds the task (its notification is queued,
  // not yet injected) and an auto-resume follow-up is guaranteed.

  const emptyStop = { hadInFlight: false, count: 0 };

  function mockStopSource(
    queue: Array<{ hadInFlight: boolean; count: number } | undefined>,
  ): StopSnapshotSource {
    let i = 0;
    return {
      consumeMainStopSnapshot() {
        const s = queue[i++];
        if (!s) return undefined;
        return { hadInFlight: s.hadInFlight, backgroundTasks: new Array(s.count).fill(0) };
      },
    };
  }

  /** Production wiring in miniature: the tracker is the pendingSource, and the
   *  handler itself resolves it from the INJECTED notification form (the SDK
   *  callback no longer resolves — it also fires for the stream-EVENT form,
   *  which precedes the injection; see emitTaskNotification). The
   *  onTaskNotification mocks below are therefore pure spies. */
  function trackerFixture(pendingToolUseIds: string[]) {
    const tracker = new BackgroundTaskTracker();
    for (const id of pendingToolUseIds) tracker.trackTaskStarted(id);
    return tracker;
  }

  const injectedNotification = (toolUseId: string, status = 'completed') => ({
    type: 'user',
    message: {
      content: [{
        type: 'text',
        text: `<task-notification>\n<task-id>task-${toolUseId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>${status}</status>\n<summary>recon done</summary>\n</task-notification>`,
      }],
    },
  }) as unknown as SDKMessage;

  /** A subagent that completes SYNCHRONOUSLY: the engine launched it async
   *  (task_started registered it) but the main chain waited for it, so its result
   *  returns as an ordinary main-chain tool_result — never an injected
   *  <task-notification>. This is the ghost-pending path the tool_result gate-2
   *  resolution fixes. */
  const toolResultUser = (toolUseId: string) => ({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'recon output' }],
    },
  }) as unknown as SDKMessage;

  /** A Monitor progress report: it IS a notification, but it announces a STEP,
   *  not a completion — no <status> at all (Story 47.4, AC5 shape 5). */
  const injectedProgressEvent = (taskId: string) => ({
    type: 'user',
    message: {
      content: [{
        type: 'text',
        text: `<task-notification>\n<task-id>${taskId}</task-id>\n<event>STEP: waiting for the daemon to come up</event>\n</task-notification>`,
      }],
    },
  }) as unknown as SDKMessage;

  const systemNotification = (toolUseId: string) => ({
    type: 'system',
    subtype: 'task_notification',
    task_id: `task-${toolUseId}`,
    tool_use_id: toolUseId,
    status: 'completed',
    summary: 'recon done',
  }) as unknown as SDKMessage;

  const followUpText = {
    type: 'assistant',
    message: { content: [{ type: 'text', text: ' synthesis' }] },
  } as unknown as SDKMessage;

  const finalResult = {
    ...(mockResultSuccessMessage as unknown as Record<string, unknown>),
    uuid: 'msg-final',
  } as unknown as SDKMessage;

  async function* timedGenerator(
    steps: Array<{ delayMs?: number; msg: SDKMessage }>,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    for (const s of steps) {
      if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
      yield s.msg;
    }
  }

  /** Yields the given messages, then hangs forever (engine gone silent). */
  async function* hangingGenerator(
    messages: SDKMessage[],
  ): AsyncGenerator<SDKMessage, void, unknown> {
    for (const m of messages) yield m;
    await new Promise<never>(() => {});
  }

  it('holds at a ledger-empty result while the tracker has pending, then completes after injection + follow-up', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg3']);
    const onComplete = vi.fn();
    const onBackgroundState = vi.fn();
    const onTaskNotification = vi.fn();
    // BOTH results see an empty Stop ledger — exactly the production incident.
    const stopSource = mockStopSource([emptyStop, emptyStop]);
    const gen = createMockGenerator([
      mockAssistantTextMessage,
      mockResultSuccessMessage,          // ledger empty BUT tracker pending → must hold
      injectedNotification('toolu_bg3'), // queued notification injected → resolves tracker
      followUpText,                      // auto-resume follow-up
      finalResult,                       // ledger empty AND tracker 0 → final
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onBackgroundState, onTaskNotification },
      { stopSource, pendingSource: tracker },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');
    expect(response.content).toContain('Hello, world!');
    expect(response.content).toContain('synthesis');
    expect(onTaskNotification).toHaveBeenCalledTimes(1);
    expect(onTaskNotification).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'toolu_bg3', status: 'completed' }));
    // Amber card: on at the tracker-held result, off at the final.
    expect(onBackgroundState).toHaveBeenNthCalledWith(1, { waiting: true, pendingCount: 1, waitingElapsedMs: 0 });
    expect(onBackgroundState).toHaveBeenNthCalledWith(2, { waiting: false, pendingCount: 0 });
    // Clean live resolution — no expiry, so the engine may stay resident.
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('ends the turn after the grace when a tracker-only hold never produces a follow-up', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_ghost']);
    const onComplete = vi.fn();
    const onBackgroundState = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    // After the held result the engine goes silent forever.
    const gen = hangingGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

    const response = await handler.processStream(
      gen,
      { onComplete, onBackgroundState },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 80 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1); // post-loop fallback, exactly once
    expect(response.done).toBe(true);
    expect(response.id).toBe('msg-456'); // the held result finalizes the turn
    // The expiry clears the amber card before completing.
    expect(onBackgroundState).toHaveBeenLastCalledWith({ waiting: false, pendingCount: 0 });
    // Expiry abandoned a parked read on the shared iterator — the caller must
    // evict a resident engine (ChatEngine.lastTurnTrackerHoldExpired plumbing).
    expect(handler.trackerHoldExpired).toBe(true);
    // The Stop ledger was empty and the 30s injection window passed: the held
    // result is the engine's FINAL one, not an interim reply (2026-10-04
    // 27b0ec59 — the script runner failed a completed call on this flag).
    expect(handler.endedWithoutResult).toBe(false);
  });

  // SR-A v2 #8: the follow-up opens with an automatic compaction — the engine is silent for
  // longer than the grace while it compacts. That start cancels the grace like generation does.
  it('a follow-up that starts by compacting cancels the grace instead of expiring', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_compact']);
    const onComplete = vi.fn();
    const compacting = { type: 'system', subtype: 'status', status: 'compacting' } as unknown as SDKMessage;
    const gen = timedGenerator([
      { msg: mockAssistantTextMessage },
      { msg: mockResultSuccessMessage },          // tracker pending → tracker-only hold, grace 80ms
      { msg: injectedNotification('toolu_compact') },
      { msg: compacting },                        // the follow-up begins: auto-compaction
      { delayMs: 300, msg: followUpText },        // compaction outlasts the grace several times over
      { msg: finalResult },
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource: mockStopSource([emptyStop, emptyStop]), pendingSource: tracker, trackerHoldGraceMs: 80 },
    );

    expect(handler.trackerHoldExpired).toBe(false);
    expect(response.id).toBe('msg-final');
    expect(response.content).toContain('synthesis');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  // RU-01.1.1 v2 #16: the same rule for a tracker-only hold — a follow-up whose API call is
  // retrying has started; its result (here a late success) decides, not the grace.
  it('a follow-up in API retries cancels the tracker-only grace instead of expiring', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_retry']);
    const onComplete = vi.fn();
    const retry = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, error: 'overloaded', error_status: 529, parent_tool_use_id: null } as unknown as SDKMessage;
    const gen = timedGenerator([
      { msg: mockAssistantTextMessage },
      { msg: mockResultSuccessMessage },          // tracker pending → tracker-only hold, grace 80ms
      { msg: injectedNotification('toolu_retry') },
      { msg: retry },                             // the follow-up's API call is being retried
      { delayMs: 300, msg: followUpText },        // the retry succeeds well past the grace
      { msg: finalResult },
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource: mockStopSource([emptyStop, emptyStop]), pendingSource: tracker, trackerHoldGraceMs: 80 },
    );

    expect(handler.trackerHoldExpired).toBe(false);
    expect(response.id).toBe('msg-final');
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('resolves gate 2 from a resumed subagent\'s notice that names only the task (no tool-use-id)', async () => {
    // Production 2026-09-24 (1sTFMaJw): a subagent stopped with background work
    // of its own, resumed on its own, and system/task_started re-registered its
    // ORIGINAL tool_use_id. Every notice after the resume carried the task id
    // but no <tool-use-id>, so the entry ghosted to the 30s grace expiry.
    const handler = new StreamHandler();
    const tracker = new BackgroundTaskTracker();
    tracker.trackTaskStarted('toolu_resumed', 'agent-aa39'); // the resume's task_started
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    const resumedNotice = {
      type: 'user',
      message: {
        content: [{
          type: 'text',
          text: '<task-notification>\n<task-id>agent-aa39</task-id>\n<status>completed</status>\n<summary>Agent "research" finished</summary>\n</task-notification>',
        }],
      },
    } as unknown as SDKMessage;
    const gen = hangingGenerator([
      mockAssistantTextMessage,
      resumedNotice,              // names the task only → resolves via the task_started mapping
      mockResultSuccessMessage,   // ledger empty AND tracker 0 → clean end, no hold
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onTaskNotification },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 80 },
    );

    expect(tracker.pending).toBe(0);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(handler.trackerHoldExpired).toBe(false);
    expect(handler.endedWithoutResult).toBe(false);
    // The UI emit keeps its tool-use-id guard (pasted-lookalike surface) — only
    // the tracker resolution learned the task-id route.
    expect(onTaskNotification).not.toHaveBeenCalled();
  });

  it('resolves gate 2 from a main-chain tool_result — a synchronously-collected subagent does not ghost', async () => {
    // Production 2026-09: queue turns ended on the 30s grace with 6-16 tasks
    // "still tracked" that had ALL completed via tool_result. system/task_started
    // registered them, but the injected-form resolver never fired — they returned
    // synchronously (main chain waited), not fire-and-forget. Without the
    // tool_result resolution this is the exact hangingGenerator shape as the
    // grace-expiry test above; the tool_result clears the tracker before the
    // result, so the turn ends cleanly instead of on an expiry + evict.
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_agent1']);
    const onComplete = vi.fn();
    const onBackgroundState = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    const gen = hangingGenerator([
      mockAssistantTextMessage,
      toolResultUser('toolu_agent1'), // synchronous subagent completion → resolves gate 2
      mockResultSuccessMessage,       // ledger empty AND tracker now 0 → clean end, no hold
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onBackgroundState },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 80 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.done).toBe(true);
    expect(tracker.pending).toBe(0);
    // No grace expiry, so no resident-engine eviction is demanded.
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('a background LAUNCH ack does not resolve gate 2 — the last notice\'s follow-up still belongs to the turn (ISSUE-160)', async () => {
    // Production 2026-10-05 (AMS fb011bf3): five async Agent launches, each
    // answered at once by an "Async agent launched successfully" tool_result
    // under the launch's own tool_use_id. Resolving on that ack emptied the
    // tracker at launch, so when the last reviewer finished mid-generation (gone
    // from the Stop ledger, notice still queued) the next result ended the turn
    // and the runner took the interim reply as the answer.
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg1']);
    const onComplete = vi.fn();
    const stopSource = mockStopSource([emptyStop, emptyStop]);
    const launchAck = {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_bg1',
          content: 'Async agent launched successfully. (This tool result is internal metadata …)',
        }],
      },
    } as unknown as SDKMessage;
    const gen = hangingGenerator([
      mockAssistantTextMessage,
      launchAck,                          // started, not finished
      mockResultSuccessMessage,           // ledger empty, tracker 1 → hold (queued-notice window)
      injectedNotification('toolu_bg1'),
      followUpText,
      finalResult,                        // the follow-up's result ends the turn
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 2_000 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');
    expect(response.content).toContain('synthesis');
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('ends the turn immediately on a main-chain synthetic API-error assistant (rate limit)', async () => {
    // Production incident 2026-07-21: the five-hour subscription limit turned the
    // auto-resume follow-up into a synthetic rate_limit assistant with NO result
    // after it (engine process gone) — the hold then waited on a dead stream.
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg_limit']); // pending work must NOT hold a failed turn
    const onComplete = vi.fn();
    const onResultError = vi.fn();
    const onBackgroundState = vi.fn();
    const apiErrorAssistant = {
      type: 'assistant',
      uuid: 'msg-api-error',
      error: 'rate_limit',
      parent_tool_use_id: null,
      message: {
        model: '<synthetic>',
        content: [{ type: 'text', text: "You've hit your session limit · resets 5pm (Asia/Seoul)" }],
      },
    } as unknown as SDKMessage;
    // After the synthetic error the engine goes silent forever.
    const gen = hangingGenerator([apiErrorAssistant]);

    const response = await handler.processStream(
      gen,
      { onComplete, onResultError, onBackgroundState },
      { stopSource: mockStopSource([]), pendingSource: tracker },
    );

    expect(response.done).toBe(true);
    expect(response.isError).toBe(true);
    expect(response.apiErrorCode).toBe('rate_limit');
    expect(response.content).toContain('session limit');
    expect(response.id).toBe('msg-api-error');
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onResultError).toHaveBeenCalledWith(
      expect.objectContaining({ subtype: 'error_api_rate_limit', result: expect.stringContaining('resets 5pm') }),
    );
    // The amber background card is cleared before completion.
    expect(onBackgroundState).toHaveBeenLastCalledWith({ waiting: false, pendingCount: 0 });
    // The errored engine must not stay resident (limit-bound until reset, may be exiting).
    expect(handler.fatalApiError).toBe(true);
  });

  it('a sidechain API-error assistant does not end the turn', async () => {
    // A subagent's failed API call surfaces to the main chain as a tool result —
    // the main turn decides for itself and ends with its own result.
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const sidechainError = {
      type: 'assistant',
      error: 'rate_limit',
      parent_tool_use_id: 'toolu_subagent',
      message: { content: [{ type: 'text', text: 'subagent hit a limit' }] },
    } as unknown as SDKMessage;
    const gen = createMockGenerator([sidechainError, mockResultSuccessMessage]);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource: mockStopSource([emptyStop]) },
    );

    expect(response.isError).toBe(false);
    expect(response.id).toBe('msg-456');
    expect(handler.fatalApiError).toBe(false);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('a notification sighting re-arms the grace and generation activity cancels it', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg3']);
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn();
    const stopSource = mockStopSource([emptyStop, emptyStop]);
    // Each gap is well under the 500ms grace, but their SUM is past it — only
    // re-arming (at the notification) and cancelling (at the follow-up text)
    // let the stream reach the final result. The last gap exceeds the grace
    // outright: it only survives because generation activity CANCELLED it.
    const gen = timedGenerator([
      { msg: mockAssistantTextMessage },
      { msg: mockResultSuccessMessage },                        // hold, grace armed (500ms)
      { delayMs: 150, msg: injectedNotification('toolu_bg3') }, // re-arms grace
      { delayMs: 150, msg: followUpText },                      // cancels grace
      { delayMs: 700, msg: finalResult },                       // past any grace — must still arrive
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onTaskNotification },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 500 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('resolves gate 2 from an UNKNOWN status (killed) — same conclusion as any other completion', async () => {
    // Story 47.4 (AC1). The injected-text path used to run the status through a
    // three-value allow-list, so `killed` parsed as "not a notification at all":
    // the hold ran to expiry with a resolved task still counted as pending.
    // Nothing about the shape differs — only the word in <status>.
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_killed']);
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn();
    const stopSource = mockStopSource([emptyStop, emptyStop]);
    const gen = createMockGenerator([
      mockAssistantTextMessage,
      mockResultSuccessMessage,                       // ledger empty + pending → hold
      injectedNotification('toolu_killed', 'killed'), // must resolve it
      followUpText,
      finalResult,
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onTaskNotification },
      { stopSource, pendingSource: tracker },
    );

    expect(onTaskNotification).toHaveBeenCalledWith(expect.objectContaining({ toolUseId: 'toolu_killed', status: 'killed' }));
    expect(tracker.pending).toBe(0);
    expect(response.id).toBe('msg-final');
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('does NOT emit or resolve from a status-less progress event (Monitor STEP, not a completion)', async () => {
    // Story 47.4 (AC5 shape 5). The parser now admits this as a notification —
    // that is the point of splitting syntax from semantics — so the guard that
    // keeps it off the screen and out of gate 2 has to live at the consumer.
    // Without it the live card would read "Background task undefined" and a
    // running task would be marked done by a progress report.
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_real']);
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    const gen = hangingGenerator([
      injectedProgressEvent('task_m1'),
      mockAssistantTextMessage,
      mockResultSuccessMessage,  // ledger empty + toolu_real still pending → hold → expiry
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onTaskNotification },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 80 },
    );

    expect(onTaskNotification).not.toHaveBeenCalled();
    expect(tracker.hasPending('toolu_real')).toBe(true);
    expect(response.id).toBe('msg-456');
    expect(handler.trackerHoldExpired).toBe(true);
  });

  // The id requirement asserted here SURVIVES Story 47.4, but its reason
  // changed: the no-id tracker fallback it used to defend against is gone, so
  // what keeps the guard is the forgery surface — a pasted notification
  // lookalike must not be able to paint a live card, and requiring the
  // tool-use-id narrows that to exact live-id collisions.
  it('does not emit an ID-LESS injected notification (pasted-lookalike guard)', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_real']);
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    const idlessNotification = {
      type: 'user',
      message: {
        content: [{
          type: 'text',
          text: '<task-notification>\n<task-id>task-anon</task-id>\n<status>completed</status>\n<summary>no tool-use-id</summary>\n</task-notification>',
        }],
      },
    } as unknown as SDKMessage;
    // Hanging tail: the hold must end via grace EXPIRY, not the generator-death fallback.
    const gen = hangingGenerator([
      idlessNotification,        // must NOT emit (would remove an arbitrary pending)
      mockAssistantTextMessage,
      mockResultSuccessMessage,  // ledger empty + toolu_real still pending → hold → expiry
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onTaskNotification },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 80 },
    );

    expect(onTaskNotification).not.toHaveBeenCalled();
    expect(tracker.hasPending('toolu_real')).toBe(true); // untouched
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(handler.trackerHoldExpired).toBe(true);
  });

  it('does NOT hold on the tracker when the Stop snapshot never arrives (crash → poller net, no 30s delay)', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg3']);
    const onComplete = vi.fn();
    // Gate 1 never answers: a missing snapshot means the control channel is
    // suspect — holding on the tracker would wait on a dead engine. The turn
    // must end at the micro-grace (pre-fix crash fallback), NOT after a
    // 30s tracker hold; the still-pending tracker then engages the poller net.
    const stopSource = mockStopSource([undefined]);
    const gen = createMockGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

    const started = Date.now();
    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource, pendingSource: tracker, stopSnapshotGraceMs: 60, trackerHoldGraceMs: 60_000 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(Date.now() - started).toBeLessThan(5_000); // ended at micro-grace, not the tracker hold
    expect(tracker.pending).toBe(1); // left for the poller net
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('emits onTaskNotification once when the same task surfaces as a system event AND an injected message', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_dup']);
    const onTaskNotification = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    const gen = createMockGenerator([
      systemNotification('toolu_dup'),   // stream event form (UI-only — resolves nothing)
      injectedNotification('toolu_dup'), // injected user-message form resolves the tracker
      mockResultSuccessMessage,          // ledger empty AND tracker 0 → final
    ]);

    const response = await handler.processStream(
      gen,
      { onTaskNotification },
      { stopSource, pendingSource: tracker },
    );

    expect(onTaskNotification).toHaveBeenCalledTimes(1);
    expect(tracker.pending).toBe(0);
    expect(response.id).toBe('msg-456');
  });

  it('holds when the stream-event form lands mid-generation and the injection arrives only after the result', async () => {
    // Production 2026-08-27 (plan-approval kill): a subagent completed while the
    // main generation was still streaming, so its stream-EVENT notification
    // arrived BEFORE the result while the injected user message was still queued
    // (landed +8ms AFTER the turn was closed). Resolving gate 2 on the event
    // form emptied the tracker, the ledger-empty result ended the turn, and the
    // injection's auto-resume follow-up became a detached ghost generation —
    // whose ExitPlanMode approval the idle sweep later aborted. The event form
    // must be UI-only; only the injected form resolves, so the result holds
    // through the window and the follow-up runs INSIDE the turn.
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg3']);
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn();
    const stopSource = mockStopSource([emptyStop, emptyStop]);
    const gen = createMockGenerator([
      systemNotification('toolu_bg3'),   // event form: task completed mid-generation
      mockAssistantTextMessage,          // main generation still streaming
      mockResultSuccessMessage,          // ledger empty — the tracker alone must hold
      injectedNotification('toolu_bg3'), // the queued injection lands after the result
      followUpText,                      // auto-resume follow-up, inside the held turn
      finalResult,
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete, onTaskNotification },
      { stopSource, pendingSource: tracker },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');            // NOT the early msg-456 close
    expect(response.content).toContain('synthesis');  // follow-up captured in the turn
    expect(onTaskNotification).toHaveBeenCalledTimes(1); // UI deduped across both forms
    expect(tracker.pending).toBe(0);                  // resolved by the injected form
    expect(handler.trackerHoldExpired).toBe(false);   // clean live resolution
  });

  it('keeps the fast path when the tracker is present but empty', async () => {
    const handler = new StreamHandler();
    const tracker = new BackgroundTaskTracker();
    const onComplete = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    const gen = createMockGenerator([mockAssistantTextMessage, mockResultSuccessMessage, followUpText]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource, pendingSource: tracker });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(response.content).not.toContain('synthesis'); // never consumed past the result
  });

  it('an error result ends the turn even with tracker pending', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg3']);
    const onComplete = vi.fn();
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
    const gen = createMockGenerator([mockResultErrorMessage]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource, pendingSource: tracker });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(true);
  });

  // Ledger-hold inactivity watchdog (2026-07-15 fix): gate 1 reports work still
  // running, but the engine can stream NOTHING forever if a background task never
  // completes (orphaned infinite poller — BangShot d49fac52). The formerly
  // unbounded ledger hold now has a rolling inactivity window.
  it('ends the turn after the inactivity window when a ledger hold goes silent forever', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const onBackgroundState = vi.fn();
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
    // After the ledger-in-flight result the engine goes silent forever.
    const gen = hangingGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

    const response = await handler.processStream(
      gen,
      { onComplete, onBackgroundState },
      { stopSource, ledgerHoldInactivityMs: 80 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1); // post-loop fallback finalizes the held result
    expect(response.done).toBe(true);
    expect(response.id).toBe('msg-456'); // the held result finalizes the turn
    // The expiry clears the amber card before completing.
    expect(onBackgroundState).toHaveBeenLastCalledWith({ waiting: false, pendingCount: 0 });
    // Expiry abandoned a parked read → the caller must evict a resident engine.
    expect(handler.trackerHoldExpired).toBe(true);
    // Unlike a tracker-only grace expiry, the engine ITSELF reported work still
    // running here — the held result stays interim for unattended callers.
    expect(handler.endedWithoutResult).toBe(true);
  });

  // 2026-10-09 (PMS runner, round 5): the engine process died during a ledger
  // hold. The SDK ends that stream by THROWING, not by finishing the generator,
  // and the flag stayed false — the runner took the held interim reply as the
  // turn's answer.
  it('flags a turn whose engine dies mid-hold (the stream throws) as ended without a result', async () => {
    const handler = new StreamHandler();
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
    const gen = createErrorGenerator([mockAssistantTextMessage, mockResultSuccessMessage, mockAssistantTextMessage], 2);

    await expect(handler.processStream(gen, { onError: vi.fn() }, { stopSource })).rejects.toThrow('Stream interrupted');
    expect(handler.endedWithoutResult).toBe(true);
  });

  it('flags a turn whose engine dies before any result (it never started) the same way', async () => {
    const handler = new StreamHandler();
    const gen = createErrorGenerator([mockAssistantTextMessage], 0);

    await expect(handler.processStream(gen, { onError: vi.fn() })).rejects.toThrow('Stream interrupted');
    expect(handler.endedWithoutResult).toBe(true);
  });

  /** A still-running subagent's record — background life, not a main-chain follow-up. */
  const sidechainText = {
    type: 'assistant',
    parent_tool_use_id: 'toolu_bg_agent',
    message: { content: [{ type: 'text', text: 'subagent working' }] },
  } as unknown as SDKMessage;

  it('re-emits the waiting state on background activity while the card is up (stale-meter anchor)', async () => {
    const handler = new StreamHandler();
    const onBackgroundState = vi.fn();
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }, emptyStop]);
    const gen = createMockGenerator([
      mockAssistantTextMessage,
      mockResultSuccessMessage, // ledger in flight → hold entry, waiting:true
      sidechainText,            // subagent activity while card is up → re-emit (throttle 0)
      sidechainText,            // → re-emit
      finalResult,              // ledger empty → waiting:false
    ]);

    await handler.processStream(
      gen,
      { onBackgroundState },
      { stopSource, backgroundWaitingReemitMs: 0 },
    );

    expect(onBackgroundState).toHaveBeenNthCalledWith(1, { waiting: true, pendingCount: 1, waitingElapsedMs: 0 });
    expect(onBackgroundState).toHaveBeenLastCalledWith({ waiting: false, pendingCount: 0 });
    // The two subagent yields (+ the final result's own yield) re-emitted the
    // waiting state so the client's stale meter re-anchors on real activity.
    const trueEmits = onBackgroundState.mock.calls.filter((c) => c[0].waiting === true);
    expect(trueEmits.length).toBeGreaterThanOrEqual(3);
  });

  // RU-01.1.1 v2 #24: the card means "the answer is done, background work keeps the
  // turn open". A main-chain follow-up that is writing (or waiting on a person) is
  // not that state — the card used to stay "running (1)" until the follow-up's result.
  describe('the card drops when a main-chain follow-up starts (RU-01.1.1 v2 #24)', () => {
    /** Interleaves card emits with the text the user sees, in arrival order. */
    function timeline() {
      const events: string[] = [];
      return {
        events,
        callbacks: {
          onBackgroundState: (s: { waiting: boolean; pendingCount: number }) => events.push(`card:${s.waiting}:${s.pendingCount}`),
          onTextChunk: () => events.push('text'),
        },
      };
    }

    it('ledger hold: clears the card the moment the follow-up writes, no re-emit while it writes', async () => {
      const handler = new StreamHandler();
      const t = timeline();
      const onComplete = vi.fn();
      const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }, emptyStop]);
      const gen = createMockGenerator([
        mockAssistantTextMessage,
        mockResultSuccessMessage, // ledger in flight → card on
        injectedNotification('toolu_bg1'),
        followUpText,             // follow-up starts → card off
        followUpText,             // still writing → no waiting:true
        finalResult,              // ledger empty → turn ends
      ]);

      const response = await handler.processStream(
        gen,
        { ...t.callbacks, onComplete },
        { stopSource, backgroundWaitingReemitMs: 0 },
      );

      const firstText = t.events.indexOf('text', t.events.indexOf('card:true:1'));
      // The card went off BEFORE the follow-up's first text reached the user …
      expect(t.events.slice(0, firstText)).toContain('card:false:0');
      expect(t.events[firstText - 1]).toBe('card:false:0');
      // … and nothing turned it back on while the follow-up wrote.
      expect(t.events.slice(firstText).some((e) => e.startsWith('card:true'))).toBe(false);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(response.id).toBe('msg-final');
    });

    it('tracker hold: clears the card when the follow-up starts after the queued notification', async () => {
      const handler = new StreamHandler();
      const tracker = trackerFixture(['toolu_bg3']);
      const t = timeline();
      const stopSource = mockStopSource([emptyStop, emptyStop]);
      const gen = createMockGenerator([
        mockAssistantTextMessage,
        mockResultSuccessMessage,          // ledger empty, tracker 1 → card on
        injectedNotification('toolu_bg3'), // tracker 0
        followUpText,                      // follow-up starts → card off
        finalResult,
      ]);

      await handler.processStream(
        gen,
        t.callbacks,
        { stopSource, pendingSource: tracker, backgroundWaitingReemitMs: 0 },
      );

      const on = t.events.indexOf('card:true:1');
      expect(on).toBeGreaterThanOrEqual(0);
      const firstFollowUpText = t.events.indexOf('text', on);
      expect(t.events[firstFollowUpText - 1]).toBe('card:false:0');
      expect(t.events.slice(firstFollowUpText).some((e) => e.startsWith('card:true'))).toBe(false);
    });

    it('raises the card again when the follow-up ends with work still in flight', async () => {
      const handler = new StreamHandler();
      const t = timeline();
      const onComplete = vi.fn();
      const stopSource = mockStopSource([
        { hadInFlight: true, count: 1 }, // first answer: card on
        { hadInFlight: true, count: 1 }, // follow-up (e.g. a steer's answer) ends, task still running
        emptyStop,
      ]);
      const gen = createMockGenerator([
        mockAssistantTextMessage,
        mockResultSuccessMessage,
        followUpText,  // card off while it writes
        mockResultSuccessMessage,
        followUpText,  // card off again
        finalResult,
      ]);

      await handler.processStream(gen, { ...t.callbacks, onComplete }, { stopSource, backgroundWaitingReemitMs: 0 });

      expect(t.events.filter((e) => e.startsWith('card:'))).toEqual([
        'card:true:1',  // first result
        'card:false:0', // follow-up starts
        'card:true:1',  // follow-up's result re-judges: work still running
        'card:false:0', // next follow-up starts
        'card:false:0', // final result
      ]);
      expect(onComplete).toHaveBeenCalledTimes(1);
    });
  });

  // RU-03.1 v2 #32: the client could only guess the wait's start from when the card
  // last came up, so a message sent during the wait (its answer lowers the card, its
  // result raises it again) restarted the card's clock at 0 while the same task kept
  // running. Every waiting:true emit now carries the wait's elapsed time.
  describe('the wait keeps its start across a follow-up while tracked work runs (RU-03.1 v2 #32)', () => {
    const elapsedOfTrueEmits = (fn: ReturnType<typeof vi.fn>) =>
      fn.mock.calls
        .map((c) => c[0] as { waiting: boolean; waitingElapsedMs?: number })
        .filter((s) => s.waiting)
        .map((s) => s.waitingElapsedMs);

    it('a message answered during the wait: the re-raised card continues from the first verdict', async () => {
      const handler = new StreamHandler();
      const tracker = trackerFixture(['toolu_sleep']);
      const onBackgroundState = vi.fn();
      const stopSource = mockStopSource([
        { hadInFlight: true, count: 1 }, // first answer: the task runs → card on, wait starts
        { hadInFlight: true, count: 1 }, // the steer's answer ends: same task still running
        emptyStop,
      ]);
      const gen = timedGenerator([
        { msg: mockAssistantTextMessage },
        { msg: mockResultSuccessMessage },
        { delayMs: 40, msg: sidechainText },  // keep-alive re-emit 40ms into the wait
        { delayMs: 40, msg: followUpText },   // the steer's answer starts → card off (task still tracked)
        { msg: mockResultSuccessMessage },    // re-judged: still running → card on again
        { msg: injectedNotification('toolu_sleep') },
        { msg: followUpText },
        { msg: finalResult },
      ]);

      await handler.processStream(
        gen,
        { onBackgroundState },
        { stopSource, pendingSource: tracker, backgroundWaitingReemitMs: 0 },
      );

      const elapsed = elapsedOfTrueEmits(onBackgroundState);
      expect(elapsed[0]).toBe(0);
      // keep-alive and re-raise both measure from the first verdict, not from their own emit
      expect(elapsed.every((e) => typeof e === 'number')).toBe(true);
      expect(Math.max(...(elapsed as number[]))).toBeGreaterThanOrEqual(70);
      const lowered = onBackgroundState.mock.calls.findIndex((c, i) => i > 0 && c[0].waiting === false);
      const afterLower = onBackgroundState.mock.calls.slice(lowered + 1).find((c) => c[0].waiting === true);
      expect(afterLower?.[0].waitingElapsedMs).toBeGreaterThanOrEqual(70);
    });

    it('the last tracked task\'s own notification ends the wait: work its follow-up starts counts anew', async () => {
      const handler = new StreamHandler();
      const tracker = trackerFixture(['toolu_build']);
      const onBackgroundState = vi.fn();
      const stopSource = mockStopSource([
        { hadInFlight: true, count: 1 }, // the build runs → card on
        { hadInFlight: true, count: 1 }, // the follow-up launched new work → card on again
        emptyStop,
      ]);
      const gen = timedGenerator([
        { msg: mockAssistantTextMessage },
        { msg: mockResultSuccessMessage },
        { delayMs: 80, msg: injectedNotification('toolu_build') }, // the last tracked task is done
        { msg: followUpText },                                      // its follow-up → card off, wait over
        { msg: mockResultSuccessMessage },                          // new work in flight → a new wait
        { msg: finalResult },
      ]);

      await handler.processStream(
        gen,
        { onBackgroundState },
        { stopSource, pendingSource: tracker, backgroundWaitingReemitMs: 1_000_000 },
      );

      const elapsed = elapsedOfTrueEmits(onBackgroundState);
      expect(elapsed).toHaveLength(2);
      expect(elapsed[0]).toBe(0);
      expect(elapsed[1]).toBeLessThan(40);
    });
  });

  it('does not re-emit the waiting state while the card is down (quiet fast path)', async () => {
    const handler = new StreamHandler();
    const onBackgroundState = vi.fn();
    const stopSource = mockStopSource([emptyStop]);
    const gen = createMockGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

    await handler.processStream(
      gen,
      { onBackgroundState },
      { stopSource, backgroundWaitingReemitMs: 0 },
    );

    // Only the turn-ending result's single waiting:false emit — no chatter.
    expect(onBackgroundState).toHaveBeenCalledTimes(1);
    expect(onBackgroundState).toHaveBeenCalledWith({ waiting: false, pendingCount: 0 });
  });

  it('re-arms the ledger inactivity window on every stream yield so a progressing hold survives', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    // First result: ledger in flight (hold). Final result: ledger empty (end).
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }, { hadInFlight: false, count: 0 }]);
    // Each gap is under the 200ms window, but their SUM (360ms) exceeds it — only
    // the per-yield re-arm lets the stream reach the final result.
    const gen = timedGenerator([
      { msg: mockAssistantTextMessage },
      { msg: mockResultSuccessMessage },   // ledger in flight → hold, window armed (200ms)
      { delayMs: 120, msg: followUpText }, // re-arms the window
      { delayMs: 120, msg: followUpText }, // re-arms again (running sum now past 200ms)
      { delayMs: 120, msg: finalResult },  // ledger empty → final
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource, ledgerHoldInactivityMs: 200 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');
    expect(response.content).toContain('synthesis'); // follow-up consumed live
    expect(handler.trackerHoldExpired).toBe(false);
  });

  // ISSUE-145: a parked human-input wait (permission / plan approval /
  // AskUserQuestion) is stream silence, so a bounded hold's window WILL reach
  // expiry during it — and the expiry path used to end the turn, settling the
  // parked question as an auto-deny the user never made. The expiry check now
  // consults the humanWaitSource probe and defers (re-arms) while it reports a
  // parked wait, keeping the SAME pending iterator read across deferrals.
  it('defers a ledger-hold expiry while a human-input wait is parked (ISSUE-145)', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }, emptyStop]);
    const gen = timedGenerator([
      { msg: mockAssistantTextMessage },
      { msg: mockResultSuccessMessage },   // ledger in flight → hold, 60ms window
      { delayMs: 200, msg: followUpText }, // the user's answer resumes the stream — past 3 expiries
      { msg: finalResult },
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource, ledgerHoldInactivityMs: 60, humanWaitSource: () => true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');
    // The deferrals re-raced the SAME pending read — the first post-silence
    // message was not swallowed by an abandoned one.
    expect(response.content).toContain('synthesis');
    expect(handler.trackerHoldExpired).toBe(false); // no eviction — the turn resolved live
  });

  it('a deferred hold still expires once the human wait is no longer parked', async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
    // Silent forever: one deferral while parked, then the un-parked expiry ends the turn.
    const gen = hangingGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);
    const humanWaitSource = vi.fn(() => false).mockReturnValueOnce(true);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource, ledgerHoldInactivityMs: 50, humanWaitSource },
    );

    expect(humanWaitSource).toHaveBeenCalledTimes(2);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456'); // held result finalizes the turn
    expect(handler.trackerHoldExpired).toBe(true); // resident engine still evicted
  });

  it('defers a tracker-hold grace expiry while a human-input wait is parked', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_145']);
    const onComplete = vi.fn();
    const stopSource = mockStopSource([emptyStop, emptyStop]);
    const gen = timedGenerator([
      { msg: mockAssistantTextMessage },
      { msg: mockResultSuccessMessage },                        // ledger empty, tracker pending → grace hold
      { delayMs: 180, msg: injectedNotification('toolu_145') }, // lands past 3 grace windows
      { msg: followUpText },
      { msg: finalResult },
    ]);

    const response = await handler.processStream(
      gen,
      { onComplete },
      { stopSource, pendingSource: tracker, trackerHoldGraceMs: 50, humanWaitSource: () => true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-final');
    expect(tracker.pending).toBe(0);
    expect(handler.trackerHoldExpired).toBe(false);
  });

  // RU-01.1.1 v2 #13: a stop during a background hold. The engine answers the
  // interrupt with nothing (measured: 0 messages in 4s), so a hold that raced only
  // the next message and its deadline waited until the stop's 3s reach deadline
  // promoted it to a hard stop — on every stop while the amber card was up.
  describe('a stop during a hold (RU-01.1.1 v2 #13)', () => {
    /** Fails the test instead of waiting out a hold window. */
    const within = <T,>(p: Promise<T>, ms: number) => Promise.race([
      p,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`still holding after ${ms}ms`)), ms)),
    ]);

    it('ends a ledger hold at once with the held result, the card down, and flags the abandoned read', async () => {
      const handler = new StreamHandler();
      const onComplete = vi.fn();
      const onBackgroundState = vi.fn();
      const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
      const gen = hangingGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

      const turn = handler.processStream(
        gen,
        { onComplete, onBackgroundState },
        { stopSource, ledgerHoldInactivityMs: 60_000 },
      );
      await vi.waitFor(() => expect(onBackgroundState).toHaveBeenCalledWith({ waiting: true, pendingCount: 1, waitingElapsedMs: 0 }));
      handler.requestStop();
      const response = await within(turn, 1000);

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(response.id).toBe('msg-456');
      expect(onBackgroundState).toHaveBeenLastCalledWith({ waiting: false, pendingCount: 0 });
      // The hold's read is still parked on the shared iterator → the caller evicts.
      expect(handler.holdStopped).toBe(true);
      expect(handler.trackerHoldExpired).toBe(false);
      // The engine still reported work running — the held reply stays interim.
      expect(handler.endedWithoutResult).toBe(true);
    });

    it('ends a tracker-only hold the same way — its held result is final', async () => {
      const handler = new StreamHandler();
      const tracker = trackerFixture(['toolu_bg_stop']);
      const onComplete = vi.fn();
      const onBackgroundState = vi.fn();
      const stopSource = mockStopSource([emptyStop]);
      const gen = hangingGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

      const turn = handler.processStream(
        gen,
        { onComplete, onBackgroundState },
        { stopSource, pendingSource: tracker, trackerHoldGraceMs: 60_000 },
      );
      await vi.waitFor(() => expect(onBackgroundState).toHaveBeenCalledWith(expect.objectContaining({ waiting: true })));
      handler.requestStop();
      const response = await within(turn, 1000);

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(response.id).toBe('msg-456');
      expect(handler.holdStopped).toBe(true);
      expect(handler.endedWithoutResult).toBe(false);
    });

    it('a stop that came during generation ends the turn at its result without entering the hold or starting a read', async () => {
      const handler = new StreamHandler();
      const onComplete = vi.fn();
      let reads = 0;
      async function* engine(): AsyncGenerator<SDKMessage, void, unknown> {
        yield mockAssistantTextMessage;
        handler.requestStop(); // the user pressed Stop while it was generating
        yield mockResultSuccessMessage; // …and the result still reports work in flight
        reads++; // a read past the result would park here
        await new Promise<never>(() => {});
      }
      const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);

      const response = await within(
        handler.processStream(engine(), { onComplete }, { stopSource, ledgerHoldInactivityMs: 60_000 }),
        1000,
      );

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(response.id).toBe('msg-456');
      expect(reads).toBe(0);
      // Nothing is parked on the shared iterator — a resident engine can stay.
      expect(handler.holdStopped).toBe(false);
      expect(handler.trackerHoldExpired).toBe(false);
    });

    // RU-01.1.1 v2 #13-②: with the carrier armed, the read the stop leaves in flight
    // goes to the engine (for its next turn) instead of being abandoned.
    it('hands the read in flight to the engine once the carrier is armed — no eviction flag', async () => {
      const handler = new StreamHandler();
      const onBackgroundState = vi.fn();
      const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
      const anchor = { type: 'command_lifecycle', command_uuid: 'turn-1', state: 'started' } as unknown as SDKMessage;
      const gen = hangingGenerator([anchor, mockAssistantTextMessage, mockResultSuccessMessage]);
      const handOverRead = vi.fn(() => true);

      const turn = handler.processStream(
        gen,
        { onComplete: vi.fn(), onBackgroundState },
        { stopSource, ledgerHoldInactivityMs: 60_000, turnPromptUuid: 'turn-1', promptCarrierProven: true, handOverRead },
      );
      await vi.waitFor(() => expect(onBackgroundState).toHaveBeenCalledWith({ waiting: true, pendingCount: 1, waitingElapsedMs: 0 }));
      handler.requestStop();
      const response = await within(turn, 1000);

      expect(response.id).toBe('msg-456');
      expect(handOverRead).toHaveBeenCalledTimes(1);
      expect(handOverRead.mock.calls[0][0]).toBeInstanceOf(Promise);
      expect(handler.holdStopped).toBe(false);
    });

    it('still flags the abandoned read when the engine cannot take it, or before the carrier is armed', async () => {
      for (const [proven, accepts] of [[true, false], [false, true]] as const) {
        const handler = new StreamHandler();
        const onBackgroundState = vi.fn();
        const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
        const gen = hangingGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);
        const handOverRead = vi.fn(() => accepts);

        const turn = handler.processStream(
          gen,
          { onComplete: vi.fn(), onBackgroundState },
          { stopSource, ledgerHoldInactivityMs: 60_000, promptCarrierProven: proven, handOverRead },
        );
        await vi.waitFor(() => expect(onBackgroundState).toHaveBeenCalledWith({ waiting: true, pendingCount: 1, waitingElapsedMs: 0 }));
        handler.requestStop();
        await within(turn, 1000);

        expect(handler.holdStopped).toBe(true);
        // Not armed (no planted id this turn): the next turn could not drop what the read brings.
        if (!proven) expect(handOverRead).not.toHaveBeenCalled();
      }
    });

    it('without a stop the hold still waits for the engine (the window, not the stop, ends it)', async () => {
      const handler = new StreamHandler();
      const onComplete = vi.fn();
      const stopSource = mockStopSource([{ hadInFlight: true, count: 1 }]);
      const gen = hangingGenerator([mockAssistantTextMessage, mockResultSuccessMessage]);

      const startedAt = Date.now();
      await handler.processStream(gen, { onComplete }, { stopSource, ledgerHoldInactivityMs: 120 });

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
      expect(handler.trackerHoldExpired).toBe(true);
      expect(handler.holdStopped).toBe(false);
    });
  });
});

describe('StreamHandler engine idle signal (session_state_changed — sdk-upstream-issues §35)', () => {
  // Shapes measured by scripts/probe-coalesced-notifications.mjs (§35). With
  // CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS the engine streams `running` as a
  // prompt starts and `idle` once nothing is left to do. Two notices queued
  // during the final generation run as ONE follow-up turn, and the first notice
  // prompt is closed by a model-less result with NO Stop behind it. The injected
  // `<task-notification>` user message itself is not streamed.

  /** A Stop ledger fed by the engine script below — a snapshot exists only
   *  where the script fires the Stop hook (real model turns), so a result
   *  without one behaves as it does live (micro-grace, then crash fallback). */
  function liveStopSource(): StopSnapshotSource & { fire(count: number): void } {
    const fired: Array<{ hadInFlight: boolean; backgroundTasks: unknown[] }> = [];
    return {
      fire(count: number) {
        fired.push({ hadInFlight: count > 0, backgroundTasks: new Array(count).fill(0) });
      },
      consumeMainStopSnapshot() {
        return fired.shift();
      },
    };
  }

  type Step = SDKMessage | { stopHook: number };

  /** Replays an engine: `{ stopHook: n }` fires the Stop hook (n tasks in
   *  flight) just ahead of the result that follows it; then the engine goes
   *  silent, so a turn that misses its end would hang into the grace. */
  async function* engine(stop: { fire(count: number): void }, steps: Step[]): AsyncGenerator<SDKMessage, void, unknown> {
    for (const s of steps) {
      if ('stopHook' in s) {
        stop.fire(s.stopHook);
        continue;
      }
      yield s;
    }
    await new Promise<never>(() => {});
  }

  const state = (s: 'running' | 'idle') =>
    ({ type: 'system', subtype: 'session_state_changed', state: s, uuid: `state-${s}`, session_id: 'session-123' }) as unknown as SDKMessage;

  const noticeEvent = (toolUseId: string) =>
    ({ type: 'system', subtype: 'task_notification', task_id: `task-${toolUseId}`, tool_use_id: toolUseId, status: 'completed', summary: 'done' }) as unknown as SDKMessage;

  /** The model-less result closing a notice prompt folded into the next one (measured shape). */
  const foldedNoticeResult = {
    type: 'result', subtype: 'success', result: '', session_id: 'session-123', uuid: 'msg-folded',
    is_error: false, num_turns: 0, stop_reason: null,
    origin: { kind: 'task-notification', producer: 'session-task' },
  } as unknown as SDKMessage;

  /** /compact's result is model-less too, but it ends the user's own turn. */
  const compactResult = {
    type: 'result', subtype: 'success', result: '', session_id: 'session-123', uuid: 'msg-compact',
    is_error: false, num_turns: 0, stop_reason: null,
  } as unknown as SDKMessage;

  const followUpText = {
    type: 'assistant',
    message: { content: [{ type: 'text', text: ' all reviewers are done' }] },
  } as unknown as SDKMessage;

  const followUpResult = {
    ...(mockResultSuccessMessage as unknown as Record<string, unknown>),
    uuid: 'msg-follow-up',
    num_turns: 1,
    origin: { kind: 'task-notification', producer: 'session-task' },
  } as unknown as SDKMessage;

  const trackerWith = (...ids: string[]) => {
    const tracker = new BackgroundTaskTracker();
    for (const id of ids) tracker.trackTaskStarted(id, `task-${id}`);
    return tracker;
  };

  it('the AMS incident: holds through the folded notice result and ends at the idle after the follow-up', async () => {
    const handler = new StreamHandler();
    const stop = liveStopSource();
    const tracker = trackerWith('toolu_correctness', 'toolu_testq');
    const onComplete = vi.fn();
    const gen = engine(stop, [
      state('running'),
      mockAssistantTextMessage,
      noticeEvent('toolu_correctness'), // both finish while this generation runs → queued
      noticeEvent('toolu_testq'),
      { stopHook: 0 },
      mockResultSuccessMessage,         // ledger empty, but the engine is not idle
      foldedNoticeResult,               // no Stop behind it — used to trip the crash fallback
      followUpText,
      { stopHook: 0 },
      followUpResult,
      state('idle'),
    ]);

    const response = await handler.processStream(gen, { onComplete }, {
      stopSource: stop, pendingSource: tracker, stopSnapshotGraceMs: 20,
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-follow-up');
    expect(response.content).toContain('Hello, world!');
    expect(response.content).toContain('all reviewers are done');
    expect(handler.trackerHoldExpired).toBe(false);
    expect(handler.endedWithoutResult).toBe(false);
    expect(handler.sessionStateSeen).toBe(true);
    // Finished tasks left the ledger at their events — no ghost for the post-turn wait.
    expect(tracker.pending).toBe(0);
  });

  it('ends at the idle right after a plain result; an idle from before this turn\'s result is ignored', async () => {
    const handler = new StreamHandler();
    const stop = liveStopSource();
    const onComplete = vi.fn();
    const gen = engine(stop, [
      state('idle'),    // the previous turn's, still buffered on a resident engine
      state('running'),
      mockAssistantTextMessage,
      { stopHook: 0 },
      mockResultSuccessMessage,
      state('idle'),
      followUpText,     // must never be consumed
    ]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource: stop });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(response.content).not.toContain('all reviewers are done');
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('an idle during a LEDGER hold is not the end — a background shell does not keep the engine running', async () => {
    const handler = new StreamHandler();
    const stop = liveStopSource();
    const tracker = trackerWith('toolu_shell');
    const onComplete = vi.fn();
    const gen = engine(stop, [
      state('running'),
      mockAssistantTextMessage,
      { stopHook: 1 },
      mockResultSuccessMessage, // the shell is still running → ledger hold
      state('idle'),            // measured: idle fires here anyway
      noticeEvent('toolu_shell'),
      followUpText,
      { stopHook: 0 },
      followUpResult,
      state('idle'),
    ]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource: stop, pendingSource: tracker });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-follow-up');
    expect(response.content).toContain('all reviewers are done');
    // Ended on the engine's idle, not on a 30s grace with the shell still tracked.
    expect(handler.trackerHoldExpired).toBe(false);
    expect(tracker.pending).toBe(0);
  });

  it('an idle wait that never sees idle ends at the grace — bounded, engine flagged for eviction', async () => {
    const handler = new StreamHandler();
    const stop = liveStopSource();
    const onComplete = vi.fn();
    const gen = engine(stop, [state('running'), mockAssistantTextMessage, { stopHook: 0 }, mockResultSuccessMessage]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource: stop, trackerHoldGraceMs: 60 });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(handler.trackerHoldExpired).toBe(true);
    expect(handler.endedWithoutResult).toBe(false);
  });

  it('an engine proven on an earlier turn is armed without a state event of its own', async () => {
    const handler = new StreamHandler();
    const stop = liveStopSource();
    const tracker = trackerWith('toolu_stale');
    const onComplete = vi.fn();
    const gen = engine(stop, [mockAssistantTextMessage, { stopHook: 0 }, mockResultSuccessMessage, state('idle')]);

    const response = await handler.processStream(gen, { onComplete }, {
      stopSource: stop, pendingSource: tracker, sessionStateProven: true, trackerHoldGraceMs: 5_000,
    });

    // A stale tracker entry no longer holds the turn to the grace: idle decides.
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('a model-less result WITHOUT the notification origin (/compact) is still a boundary', async () => {
    const handler = new StreamHandler();
    const stop = liveStopSource();
    const onComplete = vi.fn();
    const gen = engine(stop, [state('running'), compactResult]);

    const response = await handler.processStream(gen, { onComplete }, { stopSource: stop, stopSnapshotGraceMs: 20 });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-compact');
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('without the idle signal the folded notice result is still skipped — the follow-up stays in the turn', async () => {
    // An engine that never streams session state: the tracker gate decides, as
    // before. Its injected-form resolver gets nothing from this engine, so the
    // last hold ends on the grace — but with the follow-up's answer, not the
    // interim one the crash fallback used to return.
    const handler = new StreamHandler();
    const stop = liveStopSource();
    const tracker = trackerWith('toolu_correctness', 'toolu_testq');
    const onComplete = vi.fn();
    const gen = engine(stop, [
      mockAssistantTextMessage,
      noticeEvent('toolu_correctness'),
      noticeEvent('toolu_testq'),
      { stopHook: 0 },
      mockResultSuccessMessage,
      foldedNoticeResult,
      followUpText,
      { stopHook: 0 },
      followUpResult,
    ]);

    const response = await handler.processStream(gen, { onComplete }, {
      stopSource: stop, pendingSource: tracker, stopSnapshotGraceMs: 20, trackerHoldGraceMs: 60,
    });

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-follow-up');
    expect(response.content).toContain('all reviewers are done');
    expect(handler.endedWithoutResult).toBe(false);
    // The 08-27 rule still holds unarmed: the event form resolves nothing.
    expect(tracker.pending).toBe(2);
  });
});

describe('StreamHandler steer hold (Story BS-26 — third turn-boundary reason)', () => {
  // Shapes measured by scripts/probe-bs26-steer-lifecycle.mjs (sdk-upstream-issues
  // §34): the engine hands a steer's planted id back as command_lifecycle; an
  // ABSORBED steer reaches `completed` before the turn's result, a steer the
  // engine runs as its OWN follow-up turn gets `started` after the result and a
  // result of its own carrying the id as user_message_uuid.

  const TURN = 'turn-uuid';
  const STEER = 'steer-uuid';
  const emptySnap = { hadInFlight: false, backgroundTasks: [] as unknown[] };

  const lifecycle = (commandUuid: string, state: string) =>
    ({ type: 'command_lifecycle', command_uuid: commandUuid, state, uuid: `ev-${state}` }) as unknown as SDKMessage;

  const resultFor = (umu: string, uuid: string, extra: Record<string, unknown> = {}) => ({
    ...(mockResultSuccessMessage as unknown as Record<string, unknown>),
    uuid,
    user_message_uuid: umu,
    ...extra,
  }) as unknown as SDKMessage;

  /** /compact's result: no generation, num_turns 0, and NO main Stop hook (§29(f), §34). */
  const compactResult = resultFor(TURN, 'msg-compact', { result: '', num_turns: 0 });

  const followUpText = {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'steered answer' }] },
  } as unknown as SDKMessage;

  /** The engine-scoped ledger chatService injects, observable. */
  function steerLedger(initial: string[] = []) {
    const pending = new Set(initial);
    const ledger = {
      sealed: false,
      pendingAtSeal: -1,
      add(id: string) { pending.add(id); },
      source: {
        get pending() { return pending.size; },
        resolve: (id: string) => { pending.delete(id); },
        seal: () => { ledger.sealed = true; ledger.pendingAtSeal = pending.size; },
      },
    };
    return ledger;
  }

  /** Stop snapshots become consumable only when the test releases one. */
  function releasableStopSource() {
    const ready: Array<typeof emptySnap> = [];
    return {
      release() { ready.push(emptySnap); },
      source: { consumeMainStopSnapshot: () => ready.shift() } as StopSnapshotSource,
    };
  }

  async function* script(
    steps: Array<{ delayMs?: number; before?: () => void; msg: SDKMessage }>,
    hang = false,
  ): AsyncGenerator<SDKMessage, void, unknown> {
    for (const s of steps) {
      if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
      s.before?.();
      yield s.msg;
    }
    if (hang) await new Promise<never>(() => {});
  }

  it('AC11 — the incident: a snapshot-less /compact result with a queued steer does not end the turn; the follow-up streams on the same callbacks and its result ends the turn once', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger();
    const stop = releasableStopSource();
    const onComplete = vi.fn(() => {
      // AC8: the window is shut before anyone is told the turn is over.
      expect(ledger.sealed).toBe(true);
    });
    const onTextChunk = vi.fn();
    const onBackgroundState = vi.fn();

    const response = await handler.processStream(
      script([
        { msg: lifecycle(TURN, 'queued') },
        { msg: lifecycle(TURN, 'started') },
        { msg: mockInitMessage },
        { before: () => ledger.add(STEER), msg: lifecycle(STEER, 'queued') }, // chat:steer during compact
        { msg: compactResult },                                               // no Stop snapshot → crash fallback path
        { msg: lifecycle(TURN, 'completed') },
        { msg: lifecycle(STEER, 'started') },
        { msg: followUpText },                                                // generation cancels the grace…
        { delayMs: 120, before: () => stop.release(), msg: resultFor(STEER, 'msg-steer') }, // …so a slow follow-up still lands
        { msg: lifecycle(STEER, 'completed') },
      ]),
      { onComplete, onTextChunk, onBackgroundState },
      {
        stopSource: stop.source,
        stopSnapshotGraceMs: 20,
        steerSource: ledger.source,
        trackerHoldGraceMs: 50,
        turnPromptUuid: TURN,
      },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-steer');
    expect(onTextChunk).toHaveBeenCalledWith(expect.objectContaining({ content: 'steered answer' }));
    expect(ledger.source.pending).toBe(0);
    expect(ledger.pendingAtSeal).toBe(0);
    // AC6: a steer hold is not background work — no amber card at any point.
    expect(onBackgroundState).not.toHaveBeenCalledWith(expect.objectContaining({ waiting: true }));
    expect(handler.trackerHoldExpired).toBe(false);
    expect(handler.abandonedSteers).toBe(false);
  });

  // RU-01.1.1 v2 #22: the result's verdict counts steers once, then the turn waits for
  // the engine's idle (§35) with the steer window still open. A steer accepted in that
  // gap is already on the engine's input and the idle predates it — the engine runs it.
  // Sealing on that idle reported it "not executed" and handed its text back.
  it('RU-01.1.1 v2 #22 — a steer accepted during the idle-wait holds the turn for its follow-up instead of being sealed as dropped', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger();
    const stop = releasableStopSource();
    const onComplete = vi.fn();
    const onTextChunk = vi.fn();
    const sessionState = (s: 'running' | 'idle') =>
      ({ type: 'system', subtype: 'session_state_changed', state: s, uuid: `state-${s}-${Math.random()}`, session_id: 'session-123' }) as unknown as SDKMessage;

    const response = await handler.processStream(
      script([
        { msg: lifecycle(TURN, 'queued') },
        { msg: lifecycle(TURN, 'started') },
        { msg: sessionState('running') },
        { msg: mockAssistantTextMessage },
        { before: () => stop.release(), msg: resultFor(TURN, 'msg-turn') }, // ledger empty, no steer yet → idle-wait
        { before: () => ledger.add(STEER), msg: lifecycle(TURN, 'completed') }, // chat:steer lands in the gap
        { msg: sessionState('idle') },                                     // the engine's idle from BEFORE the steer
        { msg: lifecycle(STEER, 'queued') },
        { msg: lifecycle(STEER, 'started') },
        { msg: sessionState('running') },
        { msg: followUpText },
        { before: () => stop.release(), msg: resultFor(STEER, 'msg-steer') },
        { msg: sessionState('idle') },
      ], true),
      { onComplete, onTextChunk },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 60_000, promptCarrierProven: true, sessionStateProven: true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-steer');
    expect(onTextChunk).toHaveBeenCalledWith(expect.objectContaining({ content: 'steered answer' }));
    expect(ledger.pendingAtSeal).toBe(0);
    expect(handler.abandonedSteers).toBe(false);
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('AC12 — an absorbed steer (completed before the result) ends the turn at its result with no hold', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger();
    const stop = releasableStopSource();
    const onComplete = vi.fn();
    const started = Date.now();

    const response = await handler.processStream(
      script([
        { msg: lifecycle(TURN, 'queued') },
        { msg: lifecycle(TURN, 'started') },
        { msg: mockAssistantToolUseMessage },
        { before: () => ledger.add(STEER), msg: lifecycle(STEER, 'queued') },
        { msg: mockToolResultMessage },
        { msg: lifecycle(STEER, 'started') },   // absorbed at the tool boundary
        { msg: mockAssistantTextMessage },
        { before: () => stop.release(), msg: lifecycle(STEER, 'completed') },
        { msg: resultFor(TURN, 'msg-turn') },
      ], true),
      { onComplete },
      // A 60s grace: any hold at all would time this test out.
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 60_000, turnPromptUuid: TURN },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-turn');
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(ledger.sealed).toBe(true);
    expect(handler.trackerHoldExpired).toBe(false);
    expect(handler.abandonedSteers).toBe(false);
  });

  it('AC5 — a consumption signal that trails the result ends a steer-only hold on arrival, not at grace expiry', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();
    const onComplete = vi.fn(() => expect(ledger.sealed).toBe(true));

    const response = await handler.processStream(
      script([
        { msg: mockAssistantTextMessage },
        { msg: resultFor(TURN, 'msg-turn') },                // steer still pending → hold
        { delayMs: 30, msg: lifecycle(STEER, 'completed') }, // resolution lands mid-hold
      ], true),
      { onComplete },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 60_000, promptCarrierProven: true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-turn'); // the held result
    expect(handler.trackerHoldExpired).toBe(false);
    expect(handler.abandonedSteers).toBe(false);
  });

  it('AC5/AC14 — a steer hold that never sees its follow-up expires: turn ends, window sealed, engine flagged for eviction', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();
    const onComplete = vi.fn(() => expect(ledger.sealed).toBe(true));
    const onBackgroundState = vi.fn();

    const response = await handler.processStream(
      script([{ msg: mockAssistantTextMessage }, { msg: resultFor(TURN, 'msg-turn') }], true),
      { onComplete, onBackgroundState },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 50, promptCarrierProven: true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-turn');
    expect(ledger.sealed).toBe(true);
    expect(handler.trackerHoldExpired).toBe(true);
    expect(handler.abandonedSteers).toBe(true);
    expect(onBackgroundState).not.toHaveBeenCalledWith(expect.objectContaining({ waiting: true }));
  });

  // RU-01.1.1 v2 #16 (G-3 M2): the engine took the steer, then its API call for the
  // follow-up went into retries — only `api_retry` notices, for longer than the grace.
  const apiRetry = (attempt: number, parent: string | null = null) =>
    ({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, error: 'authentication_failed', error_status: 401, parent_tool_use_id: parent }) as unknown as SDKMessage;
  const authErrorAssistant = {
    type: 'assistant',
    uuid: 'msg-auth-error',
    error: 'authentication_failed',
    parent_tool_use_id: null,
    message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 401 invalid credentials' }] },
  } as unknown as SDKMessage;

  it('RU-01.1.1 v2 #16 — a taken steer whose follow-up is in API retries keeps the hold; the engine\'s error ends the turn', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();
    const onComplete = vi.fn();
    const onResultError = vi.fn();

    const response = await handler.processStream(
      script([
        { msg: lifecycle(STEER, 'started') },               // the engine takes the steer mid-turn
        { msg: mockAssistantTextMessage },
        { msg: resultFor(TURN, 'msg-turn') },               // steer taken but unfinished → steer hold, grace 50ms
        { delayMs: 20, msg: apiRetry(1) },                  // the follow-up's API call fails…
        { delayMs: 120, msg: apiRetry(2) },                 // …and the retries outlast the grace
        { delayMs: 120, msg: authErrorAssistant },          // retries exhausted → the engine's error
      ], true),
      { onComplete, onResultError },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 50, promptCarrierProven: true },
    );

    expect(handler.trackerHoldExpired).toBe(false);
    expect(handler.fatalApiError).toBe(true);
    expect(response.isError).toBe(true);
    expect(response.id).toBe('msg-auth-error');
    expect(onResultError).toHaveBeenCalledWith(expect.objectContaining({ subtype: 'error_api_authentication_failed' }));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('RU-01.1.1 v2 #16 — a taken steer the engine never answers within the grace is reported unanswered, not dropped', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();
    const onComplete = vi.fn();

    const response = await handler.processStream(
      script([
        { msg: lifecycle(STEER, 'started') },   // the engine takes the steer…
        { msg: mockAssistantTextMessage },
        { msg: resultFor(TURN, 'msg-turn') },   // …and then goes silent past the grace
      ], true),
      { onComplete },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 50, promptCarrierProven: true },
    );

    expect(response.id).toBe('msg-turn');
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(handler.trackerHoldExpired).toBe(true);
    expect(handler.unansweredTakenSteers).toBe(1);
    expect(ledger.dropped).toEqual([]); // in the record already — never handed back
  });

  it('RU-01.1.1 v2 #16 — an untaken steer at grace expiry is dropped, not reported unanswered', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();

    await handler.processStream(
      script([{ msg: mockAssistantTextMessage }, { msg: resultFor(TURN, 'msg-turn') }], true),
      { onComplete: vi.fn() },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 50, promptCarrierProven: true },
    );

    expect(handler.unansweredTakenSteers).toBe(0);
    expect(ledger.dropped).toEqual([STEER]);
  });

  it('RU-01.1.1 v2 #16 — a taken steer whose follow-up answers is not reported unanswered', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();

    const response = await handler.processStream(
      script([
        { msg: lifecycle(STEER, 'started') },
        { msg: resultFor(TURN, 'msg-turn') },
        { delayMs: 10, msg: followUpText },
        { before: () => stop.release(), msg: resultFor(STEER, 'msg-steer') },
      ], true),
      { onComplete: vi.fn() },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 50, promptCarrierProven: true },
    );

    expect(response.id).toBe('msg-steer');
    expect(handler.unansweredTakenSteers).toBe(0);
  });

  it('RU-01.1.1 v2 #16 — a sidechain api_retry does not cancel the steer-hold grace', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();

    const response = await handler.processStream(
      script([
        { msg: lifecycle(STEER, 'started') },
        { msg: resultFor(TURN, 'msg-turn') },
        { delayMs: 10, msg: apiRetry(1, 'toolu_subagent') }, // a subagent's retry is not the follow-up
      ], true),
      { onComplete: vi.fn() },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 50, promptCarrierProven: true },
    );

    expect(response.id).toBe('msg-turn');
    expect(handler.trackerHoldExpired).toBe(true);
  });

  it('AC5 — a parked human-input wait defers the steer-hold expiry (ISSUE-145 rule)', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger([STEER]);
    const stop = releasableStopSource();
    stop.release();
    const onComplete = vi.fn();

    const response = await handler.processStream(
      script([
        { msg: resultFor(TURN, 'msg-turn') },
        { delayMs: 180, msg: lifecycle(STEER, 'completed') }, // past three 50ms windows
      ], true),
      { onComplete },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 50, promptCarrierProven: true, humanWaitSource: () => true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-turn');
    expect(handler.trackerHoldExpired).toBe(false);
  });

  it('AC7 — an error result still ends the turn at once, but a queued steer flags the engine for eviction', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger([STEER]);
    const onComplete = vi.fn(() => expect(ledger.sealed).toBe(true));

    const response = await handler.processStream(
      script([{ msg: mockResultErrorMessage }], true),
      { onComplete },
      { steerSource: ledger.source, trackerHoldGraceMs: 60_000, promptCarrierProven: true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(true);
    expect(handler.abandonedSteers).toBe(true);
  });

  it('AC9 — a steer accepted while the Stop snapshot is awaited is part of that verdict', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger();
    let polls = 0;
    // The snapshot lands after a few polls; the steer arrives during the wait.
    const stopSource: StopSnapshotSource = {
      consumeMainStopSnapshot: () => {
        polls++;
        if (polls === 2) ledger.add(STEER);
        return polls >= 4 ? emptySnap : undefined;
      },
    };
    const onComplete = vi.fn();

    const response = await handler.processStream(
      script([
        { msg: mockAssistantTextMessage },
        { msg: resultFor(TURN, 'msg-turn') },
        { msg: lifecycle(STEER, 'started') },
        { msg: followUpText },
        { msg: resultFor(STEER, 'msg-steer') },
      ]),
      { onComplete },
      { stopSource, steerSource: ledger.source, trackerHoldGraceMs: 60_000, promptCarrierProven: true },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-steer');
    expect(ledger.pendingAtSeal).toBe(0);
  });

  /** Story BS-32: the full chatService ledger shape — text + "taken" flag + dropped box. */
  function droppingLedger(initial: string[] = []) {
    const pending = new Map(initial.map((id) => [id, { started: false }]));
    const ledger = {
      dropped: [] as string[],
      started: [] as string[],
      source: {
        get pending() { return pending.size; },
        get queued() { return [...pending.values()].filter((e) => !e.started).length; },
        resolve: (id: string) => { pending.delete(id); },
        markStarted: (id: string) => {
          ledger.started.push(id);
          const e = pending.get(id);
          if (e) e.started = true;
        },
        dropQueued: () => {
          for (const [id, e] of pending) if (!e.started) { ledger.dropped.push(id); pending.delete(id); }
        },
        seal: () => {},
      },
    };
    return ledger;
  }

  it('BS-32 AC2 — `started` marks the steer taken without resolving it; the queued count drops, the pending count does not', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);
    const stop = releasableStopSource();
    let queuedAfterStart = -1;

    await handler.processStream(
      script([
        { msg: lifecycle(STEER, 'started') },
        { before: () => { queuedAfterStart = handler.queuedSteerCount(); stop.release(); }, msg: mockAssistantTextMessage },
        { msg: lifecycle(STEER, 'completed') },
        { msg: resultFor(TURN, 'msg-turn') },
      ], true),
      { onComplete: vi.fn() },
      { stopSource: stop.source, steerSource: ledger.source, trackerHoldGraceMs: 60_000, promptCarrierProven: true },
    );

    expect(ledger.started).toEqual([STEER]);
    expect(queuedAfterStart).toBe(0);
    expect(ledger.dropped).toEqual([]);
  });

  it('BS-32 AC6 — an error result sealing with an untaken steer records it as dropped; a taken one is not', async () => {
    const handler = new StreamHandler();
    const TAKEN = 'steer-taken';
    const ledger = droppingLedger([STEER, TAKEN]);

    await handler.processStream(
      script([{ msg: lifecycle(TAKEN, 'started') }, { msg: mockResultErrorMessage }], true),
      { onComplete: vi.fn() },
      { steerSource: ledger.source, trackerHoldGraceMs: 60_000, promptCarrierProven: true },
    );

    expect(handler.abandonedSteers).toBe(true);
    expect(ledger.dropped).toEqual([STEER]);
  });

  it('BS-32 AC6 — a stream that ends without a result (engine closed) also seals into the dropped list', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);

    await handler.processStream(
      script([{ msg: lifecycle(TURN, 'queued') }, { msg: mockAssistantTextMessage }]),
      { onComplete: vi.fn() },
      { steerSource: ledger.source, trackerHoldGraceMs: 60_000, turnPromptUuid: TURN },
    );

    expect(ledger.dropped).toEqual([STEER]);
  });

  it('BS-32 fail-open — an unarmed turn reports no queued steer and drops nothing', async () => {
    const handler = new StreamHandler();
    const ledger = droppingLedger([STEER]);
    let queuedMidTurn = -1;

    await handler.processStream(
      script([
        { before: () => { queuedMidTurn = handler.queuedSteerCount(); }, msg: mockAssistantTextMessage },
        { msg: mockResultErrorMessage },
      ], true),
      { onComplete: vi.fn() },
      { steerSource: ledger.source, trackerHoldGraceMs: 60_000 },
    );

    expect(queuedMidTurn).toBe(0);
    expect(handler.steerSignalsArmed).toBe(false);
    expect(ledger.dropped).toEqual([]);
  });

  it('fail-open — on an engine never seen to round-trip a planted id, pending steers do not hold the turn', async () => {
    const handler = new StreamHandler();
    const ledger = steerLedger([STEER]);
    const onComplete = vi.fn();

    const response = await handler.processStream(
      script([{ msg: mockAssistantTextMessage }, { msg: mockResultSuccessMessage }], true),
      { onComplete },
      { steerSource: ledger.source, trackerHoldGraceMs: 60_000 },
    );

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
    expect(ledger.sealed).toBe(true);
    expect(handler.abandonedSteers).toBe(false);
  });
});

describe('StreamHandler startup refusal (RU-01.2.1 v2 #45 — SDK 0.3.322 startup_failure_reason)', () => {
  // Measured (verify25 A/B): a broken ~/.claude.json makes the engine write a zeroed
  // error result — empty body, the explanation in `errors` only — and exit.
  const ENGINE_WORDS = 'Configuration error in /home/u/.claude.json: JSON Parse error: Unterminated string\nFix the JSON in /home/u/.claude.json, or move the file aside to start with default settings.';
  const refusal = {
    type: 'result',
    subtype: 'error_during_execution',
    result: '',
    session_id: 'session-refused',
    uuid: 'msg-refused',
    is_error: true,
    errors: [ENGINE_WORDS],
    num_turns: 0,
    startup_failure_reason: 'config_file_invalid',
  } as unknown as SDKMessage;

  it("carries the refusal and the engine's own words on the response, and flags the engine for eviction", async () => {
    const handler = new StreamHandler();
    const onComplete = vi.fn();
    const onResultError = vi.fn();
    const response = await handler.processStream(createMockGenerator([refusal]), { onComplete, onResultError });

    expect(response.isError).toBe(true);
    expect(response.content).toBe('');
    expect(response.startupFailure).toEqual({ reason: 'config_file_invalid', message: ENGINE_WORDS });
    // The turn-end notice quotes lastMessage.
    expect(response.lastMessage).toBe(ENGINE_WORDS);
    expect(handler.startupRefused).toBe(true);
    expect(onResultError).toHaveBeenCalledWith(expect.objectContaining({ errors: [ENGINE_WORDS] }));
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('control — an ordinary error result is not a refusal', async () => {
    const handler = new StreamHandler();
    const { startup_failure_reason: _omit, ...plain } = refusal as unknown as Record<string, unknown>;
    const response = await handler.processStream(createMockGenerator([plain as unknown as SDKMessage]), { onComplete: vi.fn() });

    expect(response.isError).toBe(true);
    expect(response.startupFailure).toBeUndefined();
    expect(handler.startupRefused).toBe(false);
  });
});
