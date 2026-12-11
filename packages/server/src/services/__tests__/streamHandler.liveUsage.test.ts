import { describe, it, expect, vi } from 'vitest';
import { StreamHandler } from '../streamHandler.js';
import type { StreamCallbacks } from '@hammoc/shared';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

/**
 * RU-01.1.1 v2 verify26 #26 · #27 — the live context ring's token counts.
 *
 * #26: an API call's assistant messages carry the usage as of `message_start`
 * (output ~1); the final counts arrive only on the main-chain `message_delta`.
 * #27: an engine-authored message (`<synthetic>` model, all-zero usage — `/recap`
 * output, usage-limit notice) is not an API call and must not reset the ring.
 */

const SESSION = 'session-usage';

const init = { type: 'init', session_id: SESSION, model: 'claude-opus-5-5', cwd: '/p' } as unknown as SDKMessage;

const streamEvent = (event: Record<string, unknown>, parent: string | null = null) =>
  ({ type: 'stream_event', session_id: SESSION, parent_tool_use_id: parent, event }) as unknown as SDKMessage;

const messageStart = (parent: string | null = null) =>
  streamEvent({ type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 1 } } }, parent);

const messageDelta = (usage: Record<string, unknown>, parent: string | null = null) =>
  streamEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage }, parent);

const assistant = (
  usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number },
  opts: { model?: string; parent?: string | null; text?: string } = {},
) =>
  ({
    type: 'assistant',
    session_id: SESSION,
    parent_tool_use_id: opts.parent ?? null,
    message: {
      model: opts.model ?? 'claude-opus-5-5',
      content: [{ type: 'text', text: opts.text ?? 'answer' }],
      usage,
    },
  }) as unknown as SDKMessage;

const result = {
  type: 'result',
  subtype: 'success',
  result: 'answer',
  session_id: SESSION,
  uuid: 'res-1',
  is_error: false,
  usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  total_cost_usd: 0,
} as unknown as SDKMessage;

async function* gen(messages: SDKMessage[]): AsyncGenerator<SDKMessage, void, unknown> {
  for (const m of messages) yield m;
}

/** A tool result on the main chain makes the handler emit its running estimate. */
const toolRoundTrip = () => [
  {
    type: 'assistant',
    session_id: SESSION,
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id: 'tool-est', name: 'Read', input: { file_path: '/a' } }] },
  } as unknown as SDKMessage,
  {
    type: 'user',
    session_id: SESSION,
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_result', tool_use_id: 'tool-est', content: '' }] },
  } as unknown as SDKMessage,
];

function run(messages: SDKMessage[]) {
  const onAssistantUsage = vi.fn();
  const onContextEstimate = vi.fn();
  const callbacks: StreamCallbacks = {
    onAssistantUsage,
    onContextEstimate,
    onTextChunk: vi.fn(),
    onToolUse: vi.fn(),
    onToolResult: vi.fn(),
    onComplete: vi.fn(),
  };
  return new StreamHandler().processStream(gen(messages), callbacks).then(() => ({ onAssistantUsage, onContextEstimate }));
}

describe('StreamHandler — live usage (RU-01.1.1 v2 verify26)', () => {
  describe('#26 the main-chain message_delta carries the final counts', () => {
    it('re-emits the call usage with the final output tokens; input · cache stay as the assistant message had them', async () => {
      const { onAssistantUsage } = await run([
        init,
        messageStart(),
        assistant({ input_tokens: 3, output_tokens: 1, cache_creation_input_tokens: 500, cache_read_input_tokens: 20000 }),
        messageDelta({ output_tokens: 58 }),
        result,
      ]);
      expect(onAssistantUsage).toHaveBeenCalledTimes(2);
      expect(onAssistantUsage).toHaveBeenLastCalledWith({
        inputTokens: 3,
        outputTokens: 58,
        cacheCreationInputTokens: 500,
        cacheReadInputTokens: 20000,
      });
    });

    it('takes input · cache counts the delta does carry (the engine accumulator rule)', async () => {
      const { onAssistantUsage } = await run([
        init,
        messageStart(),
        assistant({ input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 100 }),
        messageDelta({ output_tokens: 40, input_tokens: 7, cache_read_input_tokens: null }),
        result,
      ]);
      expect(onAssistantUsage).toHaveBeenLastCalledWith({
        inputTokens: 7,
        outputTokens: 40,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 100,
      });
    });

    it('moves the running estimate to the final counts', async () => {
      const { onContextEstimate } = await run([
        init,
        messageStart(),
        assistant({ input_tokens: 100, output_tokens: 1 }),
        messageDelta({ output_tokens: 58 }),
        ...toolRoundTrip(),
        result,
      ]);
      expect(onContextEstimate).toHaveBeenCalled();
      expect(onContextEstimate.mock.calls[0][0]).toBe(158);
    });

    it('does not emit for a sidechain message_delta', async () => {
      const { onAssistantUsage } = await run([
        init,
        messageStart(),
        assistant({ input_tokens: 3, output_tokens: 1 }),
        messageDelta({ output_tokens: 999 }, 'toolu_sub'),
        result,
      ]);
      expect(onAssistantUsage).toHaveBeenCalledTimes(1);
      expect(onAssistantUsage).toHaveBeenLastCalledWith(expect.objectContaining({ outputTokens: 1 }));
    });

    it('does not lay a new call\'s delta on the previous call\'s usage', async () => {
      const { onAssistantUsage } = await run([
        init,
        messageStart(),
        assistant({ input_tokens: 3, output_tokens: 1 }),
        messageDelta({ output_tokens: 58 }),
        messageStart(),
        messageDelta({ output_tokens: 12 }),
        result,
      ]);
      expect(onAssistantUsage).toHaveBeenCalledTimes(2);
      expect(onAssistantUsage).toHaveBeenLastCalledWith(expect.objectContaining({ inputTokens: 3, outputTokens: 58 }));
    });
  });

  describe('#27 an engine-authored (`<synthetic>`) message is not a usage report', () => {
    it('keeps the last real usage and the running estimate when a synthetic all-zero message follows', async () => {
      const onTextChunk = vi.fn();
      const onAssistantUsage = vi.fn();
      const onContextEstimate = vi.fn();
      await new StreamHandler().processStream(
        gen([
          init,
          assistant({ input_tokens: 3, output_tokens: 100, cache_read_input_tokens: 20400 }),
          assistant(
            { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
            { model: '<synthetic>', text: 'recap body' },
          ),
          ...toolRoundTrip(),
          result,
        ]),
        { onAssistantUsage, onContextEstimate, onTextChunk, onToolUse: vi.fn(), onToolResult: vi.fn(), onComplete: vi.fn() },
      );
      expect(onAssistantUsage).toHaveBeenCalledTimes(1);
      expect(onAssistantUsage).toHaveBeenLastCalledWith(expect.objectContaining({ cacheReadInputTokens: 20400 }));
      expect(onContextEstimate.mock.calls[0][0]).toBe(20503);
      // The synthetic message's text still reaches the screen (F-03-05).
      expect(onTextChunk.mock.calls.some(([c]) => (c as { content: string }).content.includes('recap body'))).toBe(true);
    });

    it('parses no messageUsage for a synthetic message', () => {
      const parsed = new StreamHandler().parseMessage(
        assistant({ input_tokens: 0, output_tokens: 0 }, { model: '<synthetic>' }),
      ) as { messageUsage?: unknown };
      expect(parsed.messageUsage).toBeUndefined();
    });
  });
});
