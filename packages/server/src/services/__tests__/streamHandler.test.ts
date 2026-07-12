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

      it('keeps the real 200K window for a non-1M run (Sonnet meter stays honest)', () => {
        const bareHandler = new StreamHandler(false);
        const parsed = bareHandler.parseMessage(makeResult('claude-sonnet-4-6', 200000)) as ParsedResultMessage;
        expect(parsed.usage?.contextWindow).toBe(200000);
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
    // Amber card: on at the intermediate result, off at the final.
    expect(onBackgroundState).toHaveBeenNthCalledWith(1, { waiting: true, pendingCount: 1 });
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

  /** Production wiring in miniature: onTaskNotification resolves the tracker
   *  (streamCallbacks does exactly this), and the tracker is the pendingSource. */
  function trackerFixture(pendingToolUseIds: string[]) {
    const tracker = new BackgroundTaskTracker();
    for (const id of pendingToolUseIds) tracker.trackTaskStarted(id);
    return tracker;
  }

  const injectedNotification = (toolUseId: string) => ({
    type: 'user',
    message: {
      content: [{
        type: 'text',
        text: `<task-notification>\n<task-id>task-${toolUseId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<status>completed</status>\n<summary>recon done</summary>\n</task-notification>`,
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
    const onTaskNotification = vi.fn((data: { toolUseId?: string }) => tracker.trackTaskDone(data.toolUseId));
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
    expect(onBackgroundState).toHaveBeenNthCalledWith(1, { waiting: true, pendingCount: 1 });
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
  });

  it('a notification sighting re-arms the grace and generation activity cancels it', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_bg3']);
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn((data: { toolUseId?: string }) => tracker.trackTaskDone(data.toolUseId));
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

  it('does not resolve gate 2 from an ID-LESS injected notification (arbitrary-removal guard)', async () => {
    const handler = new StreamHandler();
    const tracker = trackerFixture(['toolu_real']);
    const onComplete = vi.fn();
    const onTaskNotification = vi.fn((data: { toolUseId?: string }) => tracker.trackTaskDone(data.toolUseId));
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
    const onTaskNotification = vi.fn((data: { toolUseId?: string }) => tracker.trackTaskDone(data.toolUseId));
    const stopSource = mockStopSource([emptyStop]);
    const gen = createMockGenerator([
      systemNotification('toolu_dup'),   // stream event form
      injectedNotification('toolu_dup'), // injected user-message form (same task)
      mockResultSuccessMessage,          // tracker resolved by the first → final
    ]);

    const response = await handler.processStream(
      gen,
      { onTaskNotification },
      { stopSource, pendingSource: tracker },
    );

    expect(onTaskNotification).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-456');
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
});
