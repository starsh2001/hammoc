import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChatService } from '../chatService.js';
import { SessionService } from '../sessionService.js';
import {
  SDKError,
  RateLimitError,
  AuthenticationError,
  NetworkError,
  InvalidPathError,
  parseSDKError,
  SDKErrorCode,
} from '../../utils/errors.js';
import type { Stats } from 'node:fs';
import path from 'path';
import fs from 'fs/promises';
import os from 'os';

// Mock the SDK query function
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: vi.fn(),
}));

// Mock fs/promises
vi.mock('fs/promises', () => ({
  default: {
    stat: vi.fn(),
  },
}));

describe('ChatService', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should create instance with default config', () => {
      const service = new ChatService();
      expect(service.getWorkingDirectory()).toBeUndefined();
    });

    it('should create instance with working directory', () => {
      const service = new ChatService({ workingDirectory: '/test/path' });
      expect(service.getWorkingDirectory()).toBe('/test/path');
    });
  });

  describe('initSession', () => {
    it('should set working directory for valid path', async () => {
      vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as Stats);

      const testPath = os.tmpdir();
      await service.initSession(testPath);

      expect(service.getWorkingDirectory()).toBe(path.resolve(testPath));
    });

    it('should throw InvalidPathError for non-existent path', async () => {
      vi.mocked(fs.stat).mockRejectedValue(new Error('ENOENT'));

      await expect(service.initSession('/non/existent/path')).rejects.toThrow(
        InvalidPathError
      );
    });

    it('should throw InvalidPathError for file path (not directory)', async () => {
      vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => false } as Stats);

      await expect(service.initSession('/some/file.txt')).rejects.toThrow(
        InvalidPathError
      );
    });
  });

  describe('setAllowedTools', () => {
    it('should set allowed tools list', () => {
      const tools = ['Read', 'Write', 'Edit'];
      service.setAllowedTools(tools);

      // Verify by trying to send a message (internal state check)
      expect(() => service.setAllowedTools(['Bash'])).not.toThrow();
    });

    it('should create a copy of the tools array', () => {
      const tools = ['Read', 'Write'];
      service.setAllowedTools(tools);
      tools.push('Edit'); // Modifying original should not affect service

      // The service should have a separate copy
      service.setAllowedTools(['Bash']);
      expect(tools).toEqual(['Read', 'Write', 'Edit']);
    });
  });

  describe('setDisallowedTools', () => {
    it('should set disallowed tools list', () => {
      const tools = ['Bash', 'Write'];
      service.setDisallowedTools(tools);
      expect(() => service.setDisallowedTools(['Edit'])).not.toThrow();
    });
  });

});

describe('Error Utilities', () => {
  describe('SDKError', () => {
    it('should create error with default code', () => {
      const error = new SDKError('Test error');
      expect(error.message).toBe('Test error');
      expect(error.code).toBe(SDKErrorCode.UNKNOWN);
      expect(error.statusCode).toBe(500);
    });

    it('should create error with specific code', () => {
      const error = new SDKError('Rate limit', SDKErrorCode.RATE_LIMIT_EXCEEDED);
      expect(error.code).toBe(SDKErrorCode.RATE_LIMIT_EXCEEDED);
      expect(error.statusCode).toBe(429);
    });

    it('should include retryAfter when provided', () => {
      const error = new SDKError('Rate limit', SDKErrorCode.RATE_LIMIT_EXCEEDED, {
        retryAfter: 60,
      });
      expect(error.retryAfter).toBe(60);
    });

    it('should serialize to JSON correctly', () => {
      const error = new SDKError('Test', SDKErrorCode.RATE_LIMIT_EXCEEDED, {
        retryAfter: 30,
      });
      const json = error.toJSON();
      expect(json).toEqual({
        name: 'SDKError',
        message: 'Test',
        code: SDKErrorCode.RATE_LIMIT_EXCEEDED,
        statusCode: 429,
        retryAfter: 30,
      });
    });
  });

  describe('RateLimitError', () => {
    it('should have correct properties', () => {
      const error = new RateLimitError(120);
      expect(error.code).toBe(SDKErrorCode.RATE_LIMIT_EXCEEDED);
      expect(error.statusCode).toBe(429);
      expect(error.retryAfter).toBe(120);
      expect(error.message).toContain('API request limit reached');
    });

    it('should use default retryAfter of 60', () => {
      const error = new RateLimitError();
      expect(error.retryAfter).toBe(60);
    });
  });

  describe('AuthenticationError', () => {
    it('should have correct properties', () => {
      const error = new AuthenticationError();
      expect(error.code).toBe(SDKErrorCode.AUTHENTICATION_ERROR);
      expect(error.statusCode).toBe(401);
      expect(error.message).toContain('claude login');
    });
  });

  describe('NetworkError', () => {
    it('should have correct properties', () => {
      const error = new NetworkError();
      expect(error.code).toBe(SDKErrorCode.NETWORK_ERROR);
      expect(error.statusCode).toBe(503);
      expect(error.message).toContain('Network connection problem');
    });
  });

  describe('InvalidPathError', () => {
    it('should include path in error', () => {
      const error = new InvalidPathError('/bad/path');
      expect(error.code).toBe(SDKErrorCode.INVALID_PATH);
      expect(error.path).toBe('/bad/path');
      expect(error.message).toContain('/bad/path');
    });
  });

  describe('parseSDKError', () => {
    it('should return SDKError as-is', () => {
      const original = new SDKError('Test');
      const parsed = parseSDKError(original);
      expect(parsed).toBe(original);
    });

    it('should parse rate limit error from message', () => {
      const error = new Error('rate limit exceeded, retry after 120');
      const parsed = parseSDKError(error);
      expect(parsed).toBeInstanceOf(RateLimitError);
      expect(parsed.retryAfter).toBe(120);
    });

    it('should parse authentication error from message', () => {
      const error = new Error('authentication failed');
      const parsed = parseSDKError(error);
      expect(parsed).toBeInstanceOf(AuthenticationError);
    });

    it('should parse network error from message', () => {
      const error = new Error('ECONNREFUSED');
      const parsed = parseSDKError(error);
      expect(parsed).toBeInstanceOf(NetworkError);
    });

    it('should return generic SDKError for unknown errors', () => {
      const error = new Error('Something went wrong');
      const parsed = parseSDKError(error);
      expect(parsed).toBeInstanceOf(SDKError);
      expect(parsed.code).toBe(SDKErrorCode.UNKNOWN);
    });

    it('should handle non-Error objects', () => {
      const parsed = parseSDKError('string error');
      expect(parsed).toBeInstanceOf(SDKError);
      expect(parsed.message).toBe('string error');
    });
  });

});

describe('Cross-Platform Path Handling', () => {
  it('should use path.resolve for absolute paths', () => {
    const relativePath = './test';
    const absolutePath = path.resolve(relativePath);
    expect(path.isAbsolute(absolutePath)).toBe(true);
  });

  it('should use path.join for path concatenation', () => {
    const basePath = os.homedir();
    const configPath = path.join(basePath, '.hammoc', 'config.json');
    expect(configPath).toContain('.hammoc');
    expect(configPath).toContain('config.json');
  });

  it('should handle path separators correctly', () => {
    const testPath = path.join('a', 'b', 'c');
    // Should work regardless of platform
    expect(testPath.split(path.sep)).toEqual(['a', 'b', 'c']);
  });
});

// Story 4.6 - Task 6: chatService 통합 테스트 확장
describe('sendMessageWithCallbacks (Story 4.6)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should pass resume option to SDK when provided', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = {
      onSessionInit: vi.fn(),
      onComplete: vi.fn(),
    };

    await service.sendMessageWithCallbacks('Test message', callbacks, {
      resume: 'existing-session-id',
    });

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          resume: 'existing-session-id',
        }),
      })
    );
  });

  it('should call onError callback when error occurs in stream', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        throw new Error('Stream error');
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = {
      onSessionInit: vi.fn(),
      onError: vi.fn(),
    };

    await expect(
      service.sendMessageWithCallbacks('Test message', callbacks)
    ).rejects.toThrow('Stream error');

    expect(callbacks.onError).toHaveBeenCalled();
  });

  it('should pass abortController to SDK', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const abortController = new AbortController();
    const callbacks = {
      onComplete: vi.fn(),
    };

    await service.sendMessageWithCallbacks('Test message', callbacks, {
      abortController,
    });

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          abortController,
        }),
      })
    );
  });

  it('should pass AsyncIterable prompt to query() when images are provided', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = {
      onComplete: vi.fn(),
    };

    await service.sendMessageWithCallbacks('Describe this image', callbacks, {
      images: [
        { mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'test.png' },
      ],
    });

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.objectContaining({
          [Symbol.asyncIterator]: expect.any(Function),
        }),
      })
    );
  });

  // Epic 38 (38.1): the prompt is ALWAYS the persistent AsyncIterable prompt
  // queue now (the single-shot string prompt is gone). The text goes into the
  // queue, not the query() `prompt` field.
  it('should pass the persistent AsyncIterable prompt queue to query() (no images)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = {
      onComplete: vi.fn(),
    };

    await service.sendMessageWithCallbacks('Hello no images', callbacks);

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.objectContaining({
          [Symbol.asyncIterator]: expect.any(Function),
        }),
      })
    );
  });

  it('should return extended ChatUsage fields in result', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: {
            input_tokens: 150000,
            output_tokens: 500,
            cache_read_input_tokens: 80000,
            cache_creation_input_tokens: 5000,
          },
          total_cost_usd: 0.05,
          modelUsage: {
            'claude-opus-4-5-20251101': {
              contextWindow: 200000,
              inputTokens: 150000,
              outputTokens: 500,
              cacheReadInputTokens: 80000,
              cacheCreationInputTokens: 5000,
              costUSD: 0.05,
              webSearchRequests: 0,
            },
          },
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = {
      onComplete: vi.fn(),
    };

    const result = await service.sendMessageWithCallbacks('Test', callbacks);

    expect(result.usage).toMatchObject({
      inputTokens: 150000,
      outputTokens: 500,
      cacheReadInputTokens: 80000,
      cacheCreationInputTokens: 5000,
      totalCostUSD: 0.05,
      contextWindow: 200000,
    });
  });

  it('should capture usage even on error result (error_max_turns)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'error_max_turns',
          result: '',
          session_id: 'test-session',
          uuid: 'msg-err',
          is_error: true,
          usage: {
            input_tokens: 195000,
            output_tokens: 100,
            cache_read_input_tokens: 10000,
            cache_creation_input_tokens: 2000,
          },
          total_cost_usd: 0.08,
          modelUsage: {
            'claude-opus-4-5-20251101': {
              contextWindow: 200000,
              inputTokens: 195000,
              outputTokens: 100,
              cacheReadInputTokens: 10000,
              cacheCreationInputTokens: 2000,
              costUSD: 0.08,
              webSearchRequests: 0,
            },
          },
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = {
      onComplete: vi.fn(),
    };

    const result = await service.sendMessageWithCallbacks('Test', callbacks);

    expect(result.isError).toBe(true);
    expect(result.usage).toBeDefined();
    expect(result.usage?.inputTokens).toBe(195000);
    expect(result.usage?.contextWindow).toBe(200000);
  });

  it('should call callbacks in correct order: onSessionInit → onTextChunk → onComplete', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const callOrder: string[] = [];

    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session', model: 'claude' };
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Hello' }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = {
      onSessionInit: vi.fn(() => callOrder.push('onSessionInit')),
      onTextChunk: vi.fn(() => callOrder.push('onTextChunk')),
      onComplete: vi.fn(() => callOrder.push('onComplete')),
    };

    await service.sendMessageWithCallbacks('Test message', callbacks);

    expect(callOrder).toEqual(['onSessionInit', 'onTextChunk', 'onComplete']);
  });

  it('should pass effort option to SDK queryOptions (Story 26.1)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = { onComplete: vi.fn() };

    await service.sendMessageWithCallbacks('Test message', callbacks, {
      effort: 'low',
    });

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          effort: 'low',
        }),
      })
    );
  });

  it('should not include effort in queryOptions when not provided (Story 26.1)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'test-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = { onComplete: vi.fn() };

    await service.sendMessageWithCallbacks('Test message', callbacks);

    // effort should not be present in queryOptions (undefined values are stripped)
    const callArgs = vi.mocked(query).mock.calls[0][0] as { options: Record<string, unknown> };
    expect(callArgs.options).not.toHaveProperty('effort');
  });

  it('passes settings.autoCompactEnabled:true to SDK queryOptions by default (shared auto-compact switch)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result', subtype: 'success', result: 'Done', session_id: 'test-session',
          uuid: 'msg-1', is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    await service.sendMessageWithCallbacks('Test message', { onComplete: vi.fn() });

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          settings: expect.objectContaining({ autoCompactEnabled: true }),
        }),
      })
    );
  });

  it('passes settings.autoCompactEnabled:false to SDK queryOptions when the preference is off', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const offService = new ChatService({ autoCompactEnabled: false });
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result', subtype: 'success', result: 'Done', session_id: 'test-session',
          uuid: 'msg-1', is_error: false, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    await offService.sendMessageWithCallbacks('Test message', { onComplete: vi.fn() });

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          settings: expect.objectContaining({ autoCompactEnabled: false }),
        }),
      })
    );
  });

  // 1M-context suffix resolution at the SDK boundary (resolveEffectiveModel).
  // Opus auto-upgrades (free on Max); Sonnet stays bare unless explicitly opted
  // in — forcing Sonnet to 1M is what tripped the "usage credits required" gate.
  const modelSentToQuery = async (model: string): Promise<unknown> => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result', subtype: 'success', result: 'Done', session_id: 'test-session',
          uuid: 'msg-1', is_error: false,
          usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);
    await service.sendMessageWithCallbacks('Test message', { onComplete: vi.fn() }, { model });
    const callArgs = vi.mocked(query).mock.calls[0][0] as { options: Record<string, unknown> };
    return callArgs.options.model;
  };

  it('leaves Sonnet bare (200K) so it does not trip the 1M credits gate', async () => {
    expect(await modelSentToQuery('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
  });

  it('honors an explicit Sonnet [1m] opt-in', async () => {
    expect(await modelSentToQuery('claude-sonnet-4-6[1m]')).toBe('claude-sonnet-4-6[1m]');
  });

  it('auto-applies [1m] for Opus (free on Max)', async () => {
    expect(await modelSentToQuery('claude-opus-4-8')).toBe('claude-opus-4-8[1m]');
  });

  it('should pass forkSession option to SDK queryOptions (Story 25.11)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'forked-session',
          uuid: 'msg-1',
          is_error: false,
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };

    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const callbacks = { onComplete: vi.fn() };

    await service.sendMessageWithCallbacks('Continue from here', callbacks, {
      resume: 'original-session-id',
      resumeSessionAt: 'assistant-uuid',
      forkSession: true,
    });

    const callArgs = vi.mocked(query).mock.calls[0][0] as { options: Record<string, unknown> };
    expect(callArgs.options).toHaveProperty('forkSession', true);
    expect(callArgs.options).toHaveProperty('resumeSessionAt', 'assistant-uuid');
    expect(callArgs.options).toHaveProperty('resume', 'original-session-id');
  });
});

// Epic 38 (Story 38.1): persistent stream core. One query() serves multiple turns
// on a single engine instance — the generator is NOT recreated per turn, and the
// control channel stays open (result ≠ generator end).
describe('persistent stream (Story 38.1)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  it('serves two sequential turns from ONE persistent query, keeping the stream alive', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    // A single output generator that yields turn-1 then turn-2 messages. Because
    // the query is persistent, both turns are read from the SAME iterator — the
    // result of turn 1 does not end it.
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'A', session_id: 's', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
        yield { type: 'result', subtype: 'success', result: 'B', session_id: 's', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    // Turn 1 — consume up to its result WITHOUT draining (manual loop, no auto-return).
    const gen1 = service.sendMessage('first prompt');
    const turn1: string[] = [];
    for (let r = await gen1.next(); !r.done; r = await gen1.next()) {
      turn1.push((r.value as { type: string }).type);
      if ((r.value as { type: string }).type === 'result') break;
    }

    // The persistent query is still alive between turns (not closed).
    expect(service.getHookBridge()).not.toBeNull();

    // Turn 2 — same instance, same persistent stream.
    const gen2 = service.sendMessage('second prompt');
    const turn2Uuids: string[] = [];
    for (let r = await gen2.next(); !r.done; r = await gen2.next()) {
      const v = r.value as { type: string; uuid?: string };
      if (v.type === 'result') { turn2Uuids.push(v.uuid ?? ''); break; }
    }

    // ONE query() for both turns (no per-turn re-spawn).
    expect(query).toHaveBeenCalledTimes(1);
    // Two independent turns sliced by their own result.
    expect(turn1).toContain('init');
    expect(turn1[turn1.length - 1]).toBe('result');
    expect(turn2Uuids).toEqual(['turn-2']);
  });

  it('routes SDK permission prompts to the CURRENT turn handler on a reused engine', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'A', session_id: 's', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
        yield { type: 'result', subtype: 'success', result: 'B', session_id: 's', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const allow = { behavior: 'allow', updatedInput: {} };
    const turn1Handler = vi.fn().mockResolvedValue(allow);
    const turn2Handler = vi.fn().mockResolvedValue(allow);

    // Turn 1 — the persistent query is created with turn 1's handler in scope.
    const gen1 = service.sendMessage('first prompt', {}, turn1Handler);
    for (let r = await gen1.next(); !r.done; r = await gen1.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    // Turn 2 — resident reuse: same instance, a NEW per-turn handler (bound to
    // the new turn's live stream in production).
    const gen2 = service.sendMessage('second prompt', {}, turn2Handler);
    for (let r = await gen2.next(); !r.done; r = await gen2.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    // The SDK holds ONE canUseTool captured at query creation. Invoking it now
    // (as the SDK would for an AskUserQuestion on turn 2) must reach turn 2's
    // handler — the creation-turn handler points at a dead stream.
    type LooseCanUseTool = (toolName: string, input: Record<string, unknown>, opts: unknown) => Promise<unknown>;
    const creationArgs = vi.mocked(query).mock.calls[0][0] as unknown as { options: { canUseTool?: LooseCanUseTool } };
    const registered = creationArgs.options.canUseTool;
    expect(registered).toBeDefined();

    const decision = await registered!('AskUserQuestion', { questions: [] }, { signal: new AbortController().signal });

    expect(turn2Handler).toHaveBeenCalledTimes(1);
    expect(turn1Handler).not.toHaveBeenCalled();
    expect(decision).toEqual(allow);
  });

  it('closes the persistent query at turn end on the callback path (regression-0 process lifecycle)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const close = vi.fn();
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'Done', session_id: 's', uuid: 'm1', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close,
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    await service.sendMessageWithCallbacks('hello', { onComplete: vi.fn() });

    // The callback path (one turn per engine instance in production) tears down
    // the persistent stream so no idle engine process leaks.
    expect(close).toHaveBeenCalledTimes(1);
    expect(service.getHookBridge()).toBeNull();
  });

  it('registers TaskCreated/TaskCompleted/Stop/SubagentStop hooks in the SDK query options', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'Done', session_id: 's', uuid: 'm1', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    await service.sendMessageWithCallbacks('hello', { onComplete: vi.fn() });

    const callArgs = vi.mocked(query).mock.calls[0][0] as { options: { hooks?: Record<string, unknown> } };
    expect(callArgs.options.hooks).toBeDefined();
    expect(Object.keys(callArgs.options.hooks!)).toEqual(
      expect.arrayContaining(['TaskCreated', 'TaskCompleted', 'Stop', 'SubagentStop'])
    );
  });
});

// Story 38.3: abort vs interrupt separation. interrupt() stops the current turn's
// generation but keeps the persistent session alive (turn-only); close() tears the
// whole session down (the "abort" verb). They must reach DIFFERENT SDK primitives.
describe('buildUserMessage attachment blocks (Story BS-11)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  function mockOneTurn(query: typeof import('@anthropic-ai/claude-agent-sdk').query) {
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'ok', session_id: 's', uuid: 't1', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);
  }

  /** Pulls the user message that sendMessage pushed onto the prompt queue. */
  async function readQueuedUserMessage(query: typeof import('@anthropic-ai/claude-agent-sdk').query) {
    const promptArg = vi.mocked(query).mock.calls[0][0].prompt as AsyncIterable<{ message: { content: unknown } }>;
    const first = await promptArg[Symbol.asyncIterator]().next();
    return first.value as { message: { content: Array<Record<string, unknown>> | string } };
  }

  it('builds a document block (with title) for PDFs and an image block for images', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    mockOneTurn(query);

    const gen = service.sendMessage('analyze these', {
      images: [
        { mimeType: 'application/pdf', data: 'JVBERi0=', name: 'report.pdf' },
        { mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'chart.png' },
      ],
    });
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    const msg = await readQueuedUserMessage(query);
    const content = msg.message.content as Array<Record<string, unknown>>;
    expect(content).toHaveLength(3);
    expect(content[0]).toEqual({ type: 'text', text: 'analyze these' });
    expect(content[1]).toEqual({
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
      title: 'report.pdf',
    });
    expect(content[2]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
    });
  });

  it('keeps image-only attachments on the image block path (no document block)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    mockOneTurn(query);

    const gen = service.sendMessage('just an image', {
      images: [{ mimeType: 'image/jpeg', data: 'ZGF0YQ==', name: 'photo.jpg' }],
    });
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    const msg = await readQueuedUserMessage(query);
    const content = msg.message.content as Array<Record<string, unknown>>;
    expect(content).toHaveLength(2);
    expect(content[1].type).toBe('image');
    expect(content.some((b) => b.type === 'document')).toBe(false);
  });
});

describe('interrupt vs close separation (Story 38.3)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  /** Build a persistent query mock and consume turn 1 up to its result WITHOUT
   *  draining, leaving the query alive (currentQuery set) for interrupt/close. */
  const startLiveQuery = async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const interrupt = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn();
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'A', session_id: 's', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
        // A second result is available so the query does not end after turn 1.
        yield { type: 'result', subtype: 'success', result: 'B', session_id: 's', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt,
      setPermissionMode: vi.fn(),
      close,
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const gen = service.sendMessage('first prompt');
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }
    return { interrupt, close };
  };

  it('interrupt() calls the persistent query interrupt() and keeps the session alive', async () => {
    const { interrupt, close } = await startLiveQuery();

    await service.interrupt();

    // Turn-only: interrupt reached, the query is NOT closed, the session survives.
    expect(interrupt).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(service.getHookBridge()).not.toBeNull();
  });

  it('close() tears down the query (session end) and does NOT interrupt', async () => {
    const { interrupt, close } = await startLiveQuery();

    await service.close();

    // Session-end: the query is closed and references cleared; interrupt untouched.
    expect(close).toHaveBeenCalledTimes(1);
    expect(interrupt).not.toHaveBeenCalled();
    expect(service.getHookBridge()).toBeNull();
  });

  it('interrupt() is a safe no-op before the first send (no live query yet)', async () => {
    await expect(service.interrupt()).resolves.toBeUndefined();
  });

  it('close() is idempotent (second call is a no-op)', async () => {
    const { close } = await startLiveQuery();

    await service.close();
    await service.close();

    // The underlying query.close() only fires once (refs cleared after the first).
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// Story 38.4: runtime model switch. setModel() reaches the LIVE persistent query
// via Query.setModel (probe-confirmed GO), resolving the [1m] suffix identically
// to the creation path, and is a safe no-op before the first send.
describe('setModel runtime injection (Story 38.4)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  /** Start a persistent query and consume turn 1 up to its result WITHOUT
   *  draining, leaving currentQuery alive so setModel can reach it. */
  const startLiveQuery = async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const setModel = vi.fn().mockResolvedValue(undefined);
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'A', session_id: 's', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
        yield { type: 'result', subtype: 'success', result: 'B', session_id: 's', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      setModel,
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    const gen = service.sendMessage('first prompt');
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }
    return { setModel };
  };

  it('calls the live query setModel and keeps the session alive', async () => {
    const { setModel } = await startLiveQuery();

    await service.setModel('claude-sonnet-4-6');

    expect(setModel).toHaveBeenCalledTimes(1);
    // Sonnet stays bare (200K) — same resolveEffectiveModel outcome as creation.
    expect(setModel).toHaveBeenCalledWith('claude-sonnet-4-6');
    // Runtime injection does NOT tear the session down.
    expect(service.getHookBridge()).not.toBeNull();
  });

  it('resolves the [1m] suffix identically to the creation path (Opus auto-upgrades)', async () => {
    const { setModel } = await startLiveQuery();

    await service.setModel('claude-opus-4-8');

    // Opus auto-applies [1m] (free on Max) via resolveEffectiveModel — the runtime
    // path must match the creation path so a switch and a fresh query agree.
    expect(setModel).toHaveBeenCalledWith('claude-opus-4-8[1m]');
  });

  it('passes undefined through to reset to the default model', async () => {
    const { setModel } = await startLiveQuery();

    await service.setModel(undefined);

    // resolveEffectiveModel(undefined) → undefined (|| undefined keeps it undefined).
    expect(setModel).toHaveBeenCalledWith(undefined);
  });

  it('is a safe no-op before the first send (no live query yet)', async () => {
    // No send happened → currentQuery is null → setModel must not throw.
    await expect(service.setModel('claude-opus-4-8')).resolves.toBeUndefined();
  });
});

// Story 38.5: process residency. (Task 6d) sendMessageSync must not hang on the
// parked persistent iterator; (Task 2) a resident engine skips the turn-end close.
describe('process residency (Story 38.5)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const resultMsg = { type: 'result', subtype: 'success', result: 'A', session_id: 's', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };

  it('sendMessageSync returns at the first result and does NOT block on the parked iterator (Task 6d)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    // A hand-driven iterator: init, then the turn result, then a PARKED next() that
    // never resolves — the real persistent stream behavior between turns. The old
    // "pull until done" loop would await that parked next() forever.
    let step = 0;
    let parkedNextCalled = false;
    const mockIterator = {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            step++;
            if (step === 1) return Promise.resolve({ value: { type: 'init', session_id: 's' }, done: false });
            if (step === 2) return Promise.resolve({ value: resultMsg, done: false });
            parkedNextCalled = true;
            return new Promise<never>(() => {}); // parked forever
          },
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    // Race against a sentinel so a regression (hang) fails fast instead of timing out.
    const sentinel = new Promise<'TIMEOUT'>((r) => setTimeout(() => r('TIMEOUT'), 1000));
    const outcome = await Promise.race([service.sendMessageSync('hello'), sentinel]);

    expect(outcome).not.toBe('TIMEOUT');
    expect(outcome).toMatchObject({ id: 'turn-1', sessionId: 's', content: 'A', done: true, isError: false });
    // The guard stopped at the result — the parked (turn-2 awaiting) next() was never pulled.
    expect(parkedNextCalled).toBe(false);
  });

  it('a resident engine skips the turn-end close (registry owns lifecycle) (Task 2)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const close = vi.fn();
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield resultMsg;
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close,
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    service.setResident(true);
    await service.sendMessageWithCallbacks('hello', { onComplete: vi.fn() });

    // Resident: the persistent query survives the turn (no close, engine still live).
    expect(close).not.toHaveBeenCalled();
    expect(service.getHookBridge()).not.toBeNull();
    expect(service.isLive()).toBe(true);
  });

  it('a non-resident engine still closes at turn end (default, regression-0)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const close = vi.fn();
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield resultMsg;
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close,
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    // No setResident(true) → default non-resident.
    await service.sendMessageWithCallbacks('hello', { onComplete: vi.fn() });

    expect(close).toHaveBeenCalledTimes(1);
    expect(service.getHookBridge()).toBeNull();
    expect(service.isLive()).toBe(false);
  });
});

// Story 32.3: standalone file rewind absorbed into the ChatEngine seam.
// The SDK mechanism (throwaway resume query + markRewindDirty + close) now lives
// here in the engine; these tests verify it directly against the mocked SDK query.
describe('rewindFiles (standalone)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should spin up a throwaway resume query with checkpointing and delegate to rewindFiles', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockResolvedValue({
      canRewind: true,
      filesChanged: ['src/index.ts', 'src/utils.ts'],
      insertions: 10,
      deletions: 5,
    });
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>
    );
    const markSpy = vi
      .spyOn(SessionService.prototype, 'markRewindDirty')
      .mockImplementation(() => {});

    const result = await service.rewindFiles({
      sessionId: 'session-abc',
      messageUuid: 'msg-123',
      dryRun: true,
    });

    // Throwaway query: empty prompt + resume + project cwd + checkpointing.
    // No `sessionId` option (CLI rejects --session-id combined with --resume).
    expect(query).toHaveBeenCalledWith({
      prompt: '',
      options: {
        resume: 'session-abc',
        cwd: '/test/path',
        enableFileCheckpointing: true,
      },
    });
    // Delegates to the SDK rewind with positional uuid + dryRun flag
    expect(mockRewindFiles).toHaveBeenCalledWith('msg-123', { dryRun: true });
    // Returns the RewindFilesResult verbatim
    expect(result).toEqual({
      canRewind: true,
      filesChanged: ['src/index.ts', 'src/utils.ts'],
      insertions: 10,
      deletions: 5,
    });
    // Side effects: markRewindDirty(cwd, sessionId) BEFORE close()
    expect(markSpy).toHaveBeenCalledWith('/test/path', 'session-abc');
    expect(mockClose).toHaveBeenCalled();
  });

  it('should return a canRewind:false result without throwing (defaults dryRun to false)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockResolvedValue({
      canRewind: false,
      error: 'No checkpoint available for this message',
    });
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>
    );
    const markSpy = vi
      .spyOn(SessionService.prototype, 'markRewindDirty')
      .mockImplementation(() => {});

    const result = await service.rewindFiles({
      sessionId: 'session-abc',
      messageUuid: 'msg-123',
    });

    expect(result.canRewind).toBe(false);
    expect(result.error).toBe('No checkpoint available for this message');
    // dryRun omitted → SDK called with { dryRun: false }
    expect(mockRewindFiles).toHaveBeenCalledWith('msg-123', { dryRun: false });
    // Side effects still run on the cannot-rewind path
    expect(markSpy).toHaveBeenCalledWith('/test/path', 'session-abc');
    expect(mockClose).toHaveBeenCalled();
  });

  it('should still markRewindDirty and close when the SDK rewind rejects, then propagate', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockRejectedValue(new Error('rewind boom'));
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>
    );
    const markSpy = vi
      .spyOn(SessionService.prototype, 'markRewindDirty')
      .mockImplementation(() => {});

    await expect(
      service.rewindFiles({ sessionId: 'session-abc', messageUuid: 'msg-123', dryRun: false })
    ).rejects.toThrow('rewind boom');

    // finally ran despite the rejection
    expect(markSpy).toHaveBeenCalledWith('/test/path', 'session-abc');
    expect(mockClose).toHaveBeenCalled();
  });
});
