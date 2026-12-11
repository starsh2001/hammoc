import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChatService, COMPACTION_LIVENESS_CEILING_MS, HOOK_LIVENESS_CEILING_MS } from '../chatService.js';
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

// RU-02 v2 #7: every SDK query() names the bundled engine — a fixed path makes that observable.
vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));

// Mock fs/promises
vi.mock('fs/promises', () => ({
  default: {
    stat: vi.fn(),
  },
}));

// The teardown hand-off walks the OS process table (WMIC / ps) — never from a unit test.
vi.mock('../backgroundTaskService.js', () => ({
  backgroundTaskService: {
    locateEngine: vi.fn(async () => null),
    engineProcessExists: vi.fn(() => true),
    engineStillRunning: vi.fn(async (): Promise<boolean | null> => true),
    beginEngineTreeCapture: vi.fn(async () => async () => ({ root: null, descendants: [] })),
    releaseEngineTree: vi.fn(async () => undefined),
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

  // RU-01.2.1 v2 verify3 #32: Hammoc's tool approval reads getPermissionMode() — a mode the
  // live engine refused must not be what it reads.
  describe('setPermissionMode on a live query', () => {
    const withQuery = (setPermissionMode: (mode: string) => Promise<void>) => {
      (service as unknown as { currentQuery: unknown }).currentQuery = { setPermissionMode };
    };

    it('keeps the previous mode when the engine refuses the switch', async () => {
      withQuery(() => Promise.reject(new Error('bypass_not_launched')));
      await expect(service.setPermissionMode('bypassPermissions')).rejects.toThrow('bypass_not_launched');
      expect(service.getPermissionMode()).toBe('default');
    });

    it('takes the mode once the engine accepts it — and not before', async () => {
      let accept!: () => void;
      withQuery(() => new Promise<void>((resolve) => { accept = resolve; }));
      const switching = service.setPermissionMode('acceptEdits');
      expect(service.getPermissionMode()).toBe('default');
      accept();
      await switching;
      expect(service.getPermissionMode()).toBe('acceptEdits');
    });

    it('with no query yet, remembers the mode for the next one', async () => {
      await service.setPermissionMode('plan');
      expect(service.getPermissionMode()).toBe('plan');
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

  it('re-attaches orphaned records of the resumed session before the engine reads it (RU-01.1.2 v2 verify22 곁가지 ⓑ)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const relink = vi.spyOn(SessionService.prototype, 'relinkOrphanedRecords').mockResolvedValue(2);
    vi.mocked(query).mockReturnValue({
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'result', subtype: 'success', result: 'Done', session_id: 's', uuid: 'm', is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    } as unknown as ReturnType<typeof query>);

    await service.sendMessageWithCallbacks('Test message', { onComplete: vi.fn() }, { resume: 'existing-session-id' });

    expect(relink).toHaveBeenCalledWith('/test/path', 'existing-session-id');
    expect(relink.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(query).mock.invocationCallOrder[0]);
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

  it('reports a turn whose engine died mid-stream as unfinished (2026-10-09)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'test-session' };
        throw new Error('Claude Code process exited with code 3221226505');
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    await expect(
      service.sendMessageWithCallbacks('Test message', { onError: vi.fn() })
    ).rejects.toThrow('exited with code');
    // What a detached caller (the script runner's spawn leg) reads after the turn.
    expect(service.lastTurnUnfinished).toBe(true);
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
    expect(callArgs.options.pathToClaudeCodeExecutable).toBe('/bundled/claude');
  });

  it('reports the creation-only params its live query was built with (RU-02 v2 #3)', async () => {
    // The reuse decision compares these with the next turn's: the live query has no setter
    // for effort or thinking, so a different request must get a fresh query.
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
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    expect(service.getQueryCreationParams()).toBeNull(); // no live query yet
    service.setResident(true); // keep the query alive past the turn, as the registry does
    const thinking = { type: 'adaptive' as const, display: 'omitted' as const };
    await service.sendMessageWithCallbacks('Test message', { onComplete: vi.fn() }, { effort: 'low', thinking });

    expect(service.getQueryCreationParams()).toEqual({ effort: 'low', thinking, maxThinkingTokens: undefined });
    expect(service.getQueryCreationParams()).not.toHaveProperty('disallowedTools');
    await service.close();
    expect(service.getQueryCreationParams()).toBeNull();

    // RU-14.3 v2 #10: the tools the caller removed are part of what the query was built with
    // (the always-removed scheduler tools are not — every query has those).
    await service.sendMessageWithCallbacks('Test message', { onComplete: vi.fn() }, { disallowedTools: ['Bash', 'PowerShell'] });
    expect(service.getQueryCreationParams()?.disallowedTools).toEqual(['Bash', 'PowerShell']);
    const created = vi.mocked(query).mock.calls.at(-1)?.[0] as { options: { disallowedTools?: string[] } };
    expect(created.options.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'PowerShell', 'ScheduleWakeup']));
    await service.close();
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
          // Idle compaction stays off: on a resident engine it would run outside any turn.
          settings: expect.objectContaining({ autoCompactEnabled: true, idleCompaction: false }),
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

  // A fired wakeup/cron job starts a turn on the resident engine with no Hammoc turn
  // consuming it (production 2026-10-09) — the engine's scheduler is never handed over.
  describe('engine scheduler tools', () => {
    const SCHEDULER_TOOLS = ['ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList'];

    const disallowedSentToQuery = async (svc: ChatService): Promise<string[]> => {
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
      await svc.sendMessageWithCallbacks('Test message', { onComplete: vi.fn() });
      const callArgs = vi.mocked(query).mock.calls[0][0] as { options: { disallowedTools?: string[] } };
      return callArgs.options.disallowedTools ?? [];
    };

    it('disallows them even when the caller disallows nothing', async () => {
      expect(await disallowedSentToQuery(service)).toEqual(expect.arrayContaining(SCHEDULER_TOOLS));
    });

    it("keeps the caller's own disallowed tools next to them", async () => {
      service.setDisallowedTools(['Bash', 'CronCreate']);
      const sent = await disallowedSentToQuery(service);
      expect(sent).toEqual(expect.arrayContaining(['Bash', ...SCHEDULER_TOOLS]));
      expect(sent.filter((t) => t === 'CronCreate')).toHaveLength(1);
    });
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

  // RU-01.1.2 v2 verify9 신규-A: the engine with 1M context turned off runs everything at 200K.
  it('creates the query bare while the engine has 1M context turned off', async () => {
    const saved = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';
    try {
      expect(await modelSentToQuery('claude-opus-4-8')).toBe('claude-opus-4-8');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = saved;
    }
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

  it('gives a fork its own session id and finds its engine by THAT id, never by the source session (RU-01.1.1 v2 #2)', async () => {
    // The fork's argv used to carry only `--resume=<source>` — shared with the engine
    // still running the source session, so the fork's engine was looked up (and, at
    // teardown, adopted or killed) as whichever engine with the source id came first.
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const { backgroundTaskService } = await import('../backgroundTaskService.js');
    vi.mocked(backgroundTaskService.locateEngine).mockClear();
    vi.mocked(backgroundTaskService.beginEngineTreeCapture).mockClear();
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'forked-session' };
        yield {
          type: 'result', subtype: 'success', result: 'Done', session_id: 'forked-session', uuid: 'msg-1', is_error: false,
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, total_cost_usd: 0.001,
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);

    await service.sendMessageWithCallbacks('Fork here', { onComplete: vi.fn() }, {
      resume: 'original-session-id',
      forkSession: true,
    });

    const options = (vi.mocked(query).mock.calls[0][0] as { options: Record<string, unknown> }).options;
    const forkId = options.sessionId as string;
    expect(forkId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(forkId).not.toBe('original-session-id');
    expect(backgroundTaskService.locateEngine).toHaveBeenCalledWith([forkId], expect.any(Number));

    await service.close();
    expect(vi.mocked(backgroundTaskService.beginEngineTreeCapture).mock.calls[0][0]).toEqual([forkId]);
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

  it('builds a text-source document block normalized to text/plain for text attachments (BS-16)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    mockOneTurn(query);

    const gen = service.sendMessage('read this code', {
      images: [
        // 'text/markdown' on purpose: the mapping must normalize media_type to
        // text/plain — the API silently DROPS other text media types (BS-16 probe Leg B)
        { mimeType: 'text/markdown', data: 'Y29uc3QgeCA9IDE7Cg==', name: 'snippet.md' },
      ],
    });
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    const msg = await readQueuedUserMessage(query);
    const content = msg.message.content as Array<Record<string, unknown>>;
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({ type: 'text', text: 'read this code' });
    expect(content[1]).toEqual({
      type: 'document',
      source: { type: 'text', media_type: 'text/plain', data: 'const x = 1;\n' },
      title: 'snippet.md',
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

  it('sends attachment blocks alone when there is no text — no empty text block (RU-03.3 v2 #27)', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    mockOneTurn(query);

    const gen = service.sendMessage('', {
      images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=', name: 'shot.png' }],
    });
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    const msg = await readQueuedUserMessage(query);
    const content = msg.message.content as Array<Record<string, unknown>>;
    expect(content).toEqual([
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    ]);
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

  it('close() starts the tree capture BEFORE the query closes, finishes it AFTER, and releases last (teardown hand-off)', async () => {
    // The part of the capture that needs the engine alive (finding it) precedes
    // query.close(); the walk that may follow the engine's exit (win32) runs after it,
    // so a stop is never held behind the walk (RU-01.1.1 v2 #3); the policy decision
    // (survive vs kill, read inside releaseEngineTree) comes last.
    const { backgroundTaskService } = await import('../backgroundTaskService.js');
    const locate = vi.mocked(backgroundTaskService.locateEngine);
    const begin = vi.mocked(backgroundTaskService.beginEngineTreeCapture);
    const release = vi.mocked(backgroundTaskService.releaseEngineTree);
    locate.mockClear();
    begin.mockClear();
    release.mockClear();
    const root = { pid: 900, name: 'claude.exe', creationDate: 'T0' };
    const snapshot = { root, descendants: [] };
    const order: string[] = [];
    locate.mockImplementationOnce(async () => { order.push('locate'); return root; });
    begin.mockImplementationOnce(async () => {
      order.push('begin');
      return async () => { order.push('finish'); return snapshot; };
    });
    release.mockImplementationOnce(async () => { order.push('release'); });

    const resumed = new ChatService({ workingDirectory: '/test/dir' });
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const close = vi.fn(() => { order.push('query.close'); });
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'existing-session-id' };
        yield { type: 'result', subtype: 'success', result: 'A', session_id: 'existing-session-id', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
        yield { type: 'result', subtype: 'success', result: 'B', session_id: 'existing-session-id', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close,
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);
    resumed.setResident(true);
    const gen = resumed.sendMessage('first prompt', { resume: 'existing-session-id' });
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    // The engine was located during the turn, once — not at close.
    expect(order).toEqual(['locate']);

    await resumed.close();

    expect(order).toEqual(['locate', 'begin', 'query.close', 'finish', 'release']);
    expect(locate).toHaveBeenCalledTimes(1);
    // Both lookups ask for THIS query's engine by its spawn time — the session's
    // newest may be a successor (RU-01.1.1 v2 verify2 new-C).
    expect(locate).toHaveBeenCalledWith(['existing-session-id'], expect.any(Number));
    expect(begin.mock.calls[0][0]).toEqual(['existing-session-id']);
    await expect(begin.mock.calls[0][1]).resolves.toEqual(root);
    expect(begin.mock.calls[0][2]).toBe(locate.mock.calls[0][1]);
    // The transcript the engine wrote its launches to — it tells the background tasks
    // apart from the rest of the engine's tree (RU-01.1.1 v2 verify12 new-A).
    expect(release).toHaveBeenCalledWith(['existing-session-id'], snapshot, { projectSlug: '-test-dir', sessionId: 'existing-session-id' });
  });

  // RU-01.1.1 v2 #23: a new conversation sent without a session id used to leave the
  // engine argv naming no session, and its close skipped the capture (no background
  // hand-off, no "survival off" kill). The server now chooses the id it runs as.
  it('close() captures by the server-chosen id when a new conversation was sent without one', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const { backgroundTaskService } = await import('../backgroundTaskService.js');
    vi.mocked(backgroundTaskService.beginEngineTreeCapture).mockClear();
    vi.mocked(query).mockClear();
    await startLiveQuery();

    await service.close();

    const sent = (vi.mocked(query).mock.calls[0][0] as { options: { sessionId?: string } }).options;
    expect(sent.sessionId).toEqual(expect.any(String));
    expect(vi.mocked(backgroundTaskService.beginEngineTreeCapture).mock.calls[0][0]).toEqual([sent.sessionId]);
  });

  it('RU-09.1.1 v2 #30 — close() resolves only after the query reports its engine exited (return() after close())', async () => {
    // The CLI writes its conversation record as it exits; a project delete removes the record
    // folder once close() resolves, so close() must not resolve while the engine is still exiting.
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const order: string[] = [];
    let engineExited!: () => void;
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 's' };
        yield { type: 'result', subtype: 'success', result: 'A', session_id: 's', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
        yield { type: 'result', subtype: 'success', result: 'B', session_id: 's', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(() => { order.push('query.close'); }),
      return: vi.fn(() => {
        order.push('query.return');
        return new Promise<IteratorResult<unknown>>((resolve) => {
          engineExited = () => { order.push('engine exited'); resolve({ done: true, value: undefined }); };
        });
      }),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);
    const gen = service.sendMessage('first prompt');
    for (let r = await gen.next(); !r.done; r = await gen.next()) {
      if ((r.value as { type: string }).type === 'result') break;
    }

    let closed = false;
    const closing = service.close().then(() => { closed = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['query.close', 'query.return']);
    expect(closed).toBe(false);

    engineExited();
    await closing;
    expect(order).toEqual(['query.close', 'query.return', 'engine exited']);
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

  // RU-01.1.2 v2 verify9 신규-A: with CLAUDE_CODE_DISABLE_1M_CONTEXT on, the engine rejects
  // every `[1m]` alias on a switch (alias_1m_disabled) — the switch and the creation send bare.
  it('sends the alias bare while the engine has 1M context turned off', async () => {
    const saved = process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
    process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';
    try {
      const { setModel } = await startLiveQuery();
      await service.setModel('opus');
      expect(setModel).toHaveBeenCalledWith('opus');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT;
      else process.env.CLAUDE_CODE_DISABLE_1M_CONTEXT = saved;
    }
  });

  // RU-01.1.2 v2 verify12 신규-A (owner answer ⓐ): 1M turned off by a source Hammoc does not
  // read — the engine's refusal code teaches the session, and the switch is made bare.
  describe('engine answers that 1M is off (verify12 신규-A)', () => {
    const liveQueryOf = async (sessionId: string, setModel: ReturnType<typeof vi.fn>) => {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      const mockIterator = {
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'system', subtype: 'init', session_id: sessionId };
          yield { type: 'result', subtype: 'success', result: 'A', session_id: sessionId, uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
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
    };
    const refusal = (errorCode: string) =>
      Object.assign(new Error(`set_model refused (${errorCode})`), { errorCode });

    it('learns it from alias_1m_disabled and switches bare on the same engine', async () => {
      const setModel = vi.fn()
        .mockRejectedValueOnce(refusal('alias_1m_disabled'))
        .mockResolvedValue(undefined);
      await liveQueryOf('learn-switch-1', setModel);

      await expect(service.setModel('sonnet')).resolves.toBeUndefined();
      expect(setModel.mock.calls.map((c) => c[0])).toEqual(['sonnet[1m]', 'sonnet']);
      // The session keeps the answer: the next switch goes bare at once.
      await service.setModel('claude-opus-5-5');
      expect(setModel).toHaveBeenLastCalledWith('claude-opus-5-5');

      // A fresh engine resuming that session is created bare too.
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      vi.mocked(query).mockClear();
      const fresh = new ChatService({ workingDirectory: '/test/path' });
      vi.mocked(query).mockReturnValue({
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'result', subtype: 'success', result: 'B', session_id: 'learn-switch-1', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
        },
        interrupt: vi.fn(),
        setPermissionMode: vi.fn(),
      } as unknown as ReturnType<typeof query>);
      await fresh.sendMessageWithCallbacks('again', { onComplete: vi.fn() }, { model: 'opus', resume: 'learn-switch-1' });
      expect((vi.mocked(query).mock.calls[0][0] as { options: Record<string, unknown> }).options.model).toBe('opus');
    });

    it('leaves another refusal to the caller (no retry, nothing learned)', async () => {
      const setModel = vi.fn().mockRejectedValueOnce(refusal('alias_1m_unsupported')).mockResolvedValue(undefined);
      await liveQueryOf('learn-switch-2', setModel);

      await expect(service.setModel('sonnet')).rejects.toThrow('alias_1m_unsupported');
      expect(setModel).toHaveBeenCalledTimes(1);
      await service.setModel('sonnet');
      expect(setModel).toHaveBeenLastCalledWith('sonnet[1m]');
    });

    // RU-01.1.2 v2 verify16 신규-A ②: a full id is not an alias — its `[1m]` form is refused as
    // `unavailable_for_account`, which only the bare id's acceptance tells apart from "no access".
    describe('full model id refused at 1M (verify16 신규-A ②)', () => {
      it('switches bare on the same engine and learns that model only', async () => {
        const setModel = vi.fn()
          .mockRejectedValueOnce(refusal('unavailable_for_account'))
          .mockResolvedValue(undefined);
        await liveQueryOf('learn-full-1', setModel);

        await expect(service.setModel('claude-sonnet-4-6[1m]')).resolves.toBeUndefined();
        expect(setModel.mock.calls.map((c) => c[0])).toEqual(['claude-sonnet-4-6[1m]', 'claude-sonnet-4-6']);
        // Learned for that model: the next switch to it goes bare at once …
        await service.setModel('claude-sonnet-4-6[1m]');
        expect(setModel).toHaveBeenLastCalledWith('claude-sonnet-4-6');
        // … while another family's 1M is left alone.
        await service.setModel('claude-opus-5-5');
        expect(setModel).toHaveBeenLastCalledWith('claude-opus-5-5[1m]');

        // A fresh engine resuming that session creates that model bare.
        const { query } = await import('@anthropic-ai/claude-agent-sdk');
        vi.mocked(query).mockClear();
        const fresh = new ChatService({ workingDirectory: '/test/path' });
        vi.mocked(query).mockReturnValue({
          [Symbol.asyncIterator]: async function* () {
            yield { type: 'result', subtype: 'success', result: 'B', session_id: 'learn-full-1', uuid: 'turn-2', is_error: false, usage, total_cost_usd: 0.001 };
          },
          interrupt: vi.fn(),
          setPermissionMode: vi.fn(),
        } as unknown as ReturnType<typeof query>);
        await fresh.sendMessageWithCallbacks('again', { onComplete: vi.fn() }, { model: 'claude-sonnet-4-6[1m]', resume: 'learn-full-1' });
        expect((vi.mocked(query).mock.calls[0][0] as { options: Record<string, unknown> }).options.model).toBe('claude-sonnet-4-6');
      });

      it('throws the original refusal when the bare id is refused too (nothing learned)', async () => {
        const original = refusal('unavailable_for_account');
        const setModel = vi.fn()
          .mockRejectedValueOnce(original)
          .mockRejectedValueOnce(refusal('unavailable_for_account'))
          .mockResolvedValue(undefined);
        await liveQueryOf('learn-full-2', setModel);

        await expect(service.setModel('claude-opus-5-5')).rejects.toBe(original);
        expect(setModel.mock.calls.map((c) => c[0])).toEqual(['claude-opus-5-5[1m]', 'claude-opus-5-5']);
        await service.setModel('claude-opus-5-5');
        expect(setModel).toHaveBeenLastCalledWith('claude-opus-5-5[1m]');
      });

      it('does not retry a refusal of an id sent without [1m]', async () => {
        const setModel = vi.fn().mockRejectedValueOnce(refusal('unavailable_for_account')).mockResolvedValue(undefined);
        await liveQueryOf('learn-full-3', setModel);

        await expect(service.setModel('claude-sonnet-4-6')).rejects.toThrow('unavailable_for_account');
        expect(setModel).toHaveBeenCalledTimes(1);
      });
    });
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

  // RU-01.1.1 v2 #20 (G-3 batch 21): an idle resident engine killed from outside kept
  // reading live — the query object is cleared only by close().
  describe('isLive() looks at the engine process (RU-01.1.1 v2 #20)', () => {
    const root = { pid: 4321, name: 'claude', creationDate: 'T0' };

    async function residentTurn(located: typeof root | null) {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      const { backgroundTaskService } = await import('../backgroundTaskService.js');
      vi.mocked(backgroundTaskService.locateEngine).mockResolvedValueOnce(located);
      vi.mocked(query).mockReturnValue({
        [Symbol.asyncIterator]: async function* () {
          yield { type: 'init', session_id: 'existing-session-id' };
          yield { ...resultMsg, session_id: 'existing-session-id' };
        },
        interrupt: vi.fn(),
        setPermissionMode: vi.fn(),
        close: vi.fn(),
      } as unknown as ReturnType<typeof query>);
      service.setResident(true);
      await service.sendMessageWithCallbacks('hello', { onComplete: vi.fn() }, { resume: 'existing-session-id' });
      return backgroundTaskService;
    }

    it('reads false once the located engine process has exited', async () => {
      const bts = await residentTurn(root);
      expect(service.isLive()).toBe(true);
      vi.mocked(bts.engineProcessExists).mockReturnValue(false); // `kill -TERM` from outside
      expect(service.isLive()).toBe(false);
      expect(service.isLive()).toBe(false);
      vi.mocked(bts.engineProcessExists).mockReturnValue(true);
    });

    it('reads false when the engine pid now belongs to another process (pid reuse)', async () => {
      const bts = await residentTurn(root);
      vi.mocked(bts.engineStillRunning).mockResolvedValueOnce(false);
      expect(service.isLive()).toBe(true); // the probe passes; the identity re-check runs beside it
      await new Promise((r) => setTimeout(r, 0));
      expect(service.isLive()).toBe(false);
      expect(bts.engineStillRunning).toHaveBeenCalledWith(root);
    });

    it('an identity check that cannot read the table is not death', async () => {
      const bts = await residentTurn(root);
      vi.mocked(bts.engineStillRunning).mockResolvedValueOnce(null);
      expect(service.isLive()).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(service.isLive()).toBe(true);
    });

    it('an engine not located yet answers from the query object — no evidence is not death', async () => {
      const bts = await residentTurn(null);
      vi.mocked(bts.engineProcessExists).mockReturnValue(false);
      expect(service.isLive()).toBe(true);
      vi.mocked(bts.engineProcessExists).mockReturnValue(true);
    });

    // RU-01.1.1 v2 #23: a new conversation sent without a session id (the `chat:send`
    // contract allows it) left the engine argv naming no session — it was never located,
    // and isLive() kept answering from the query object after the engine died.
    it('a new conversation sent without a session id runs as a server-chosen id, is located by it, and reads false once it dies', async () => {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      const { backgroundTaskService } = await import('../backgroundTaskService.js');
      vi.mocked(query).mockClear();
      vi.mocked(backgroundTaskService.locateEngine).mockClear();
      vi.mocked(backgroundTaskService.locateEngine).mockResolvedValueOnce(root);
      vi.mocked(query).mockImplementation(((args: { options: { sessionId?: string } }) => ({
        [Symbol.asyncIterator]: async function* () {
          // The engine runs as the id it was given (`--session-id`) and reports it.
          const sid = args.options.sessionId ?? 'engine-minted-id';
          yield { type: 'init', session_id: sid };
          yield { ...resultMsg, session_id: sid };
        },
        interrupt: vi.fn(),
        setPermissionMode: vi.fn(),
        close: vi.fn(),
      })) as unknown as typeof query);
      service.setResident(true);

      await service.sendMessageWithCallbacks('hello', { onComplete: vi.fn() });

      const sent = (vi.mocked(query).mock.calls[0][0] as { options: { sessionId?: string; resume?: string } }).options;
      expect(sent.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(sent.resume).toBeUndefined();
      expect(vi.mocked(backgroundTaskService.locateEngine)).toHaveBeenCalledWith([sent.sessionId], expect.anything());
      await new Promise((r) => setTimeout(r, 0));
      expect(service.isLive()).toBe(true);
      vi.mocked(backgroundTaskService.engineProcessExists).mockReturnValue(false); // killed from outside
      expect(service.isLive()).toBe(false);
      vi.mocked(backgroundTaskService.engineProcessExists).mockReturnValue(true);
    });

    it('a resumed conversation is not given a second session id', async () => {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      vi.mocked(query).mockClear();
      await residentTurn(root);
      const sent = (vi.mocked(query).mock.calls[0][0] as { options: { sessionId?: string; resume?: string } }).options;
      expect(sent.resume).toBe('existing-session-id');
      expect(sent.sessionId).toBeUndefined();
    });

    it('close() forgets the engine process — the next query starts with no verdict', async () => {
      const bts = await residentTurn(root);
      vi.mocked(bts.engineProcessExists).mockReturnValue(false);
      expect(service.isLive()).toBe(false);
      await service.close();
      vi.mocked(bts.engineProcessExists).mockReturnValue(true);
      await residentTurn(null);
      expect(service.isLive()).toBe(true);
    });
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
// The SDK mechanism (throwaway resume query with a message-less input + close) now lives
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

    const result = await service.rewindFiles({
      sessionId: 'session-abc',
      messageUuid: 'msg-123',
      dryRun: true,
    });

    // Throwaway query: message-less input (RU-01.1.2 v2 verify21 신규-A) + resume +
    // project cwd + checkpointing. No `sessionId` option (CLI rejects --session-id
    // combined with --resume).
    expect(query).toHaveBeenCalledWith({
      prompt: expect.anything(),
      options: {
        resume: 'session-abc',
        cwd: '/test/path',
        enableFileCheckpointing: true,
        pathToClaudeCodeExecutable: '/bundled/claude',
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

    const result = await service.rewindFiles({
      sessionId: 'session-abc',
      messageUuid: 'msg-123',
    });

    expect(result.canRewind).toBe(false);
    expect(result.error).toBe('No checkpoint available for this message');
    // dryRun omitted → SDK called with { dryRun: false }
    expect(mockRewindFiles).toHaveBeenCalledWith('msg-123', { dryRun: false });
    expect(mockClose).toHaveBeenCalled();
  });

  it('should still close when the SDK rewind rejects, then propagate', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const mockClose = vi.fn();
    const mockRewindFiles = vi.fn().mockRejectedValue(new Error('rewind boom'));
    vi.mocked(query).mockReturnValue(
      { rewindFiles: mockRewindFiles, close: mockClose } as unknown as ReturnType<typeof query>
    );

    await expect(
      service.rewindFiles({ sessionId: 'session-abc', messageUuid: 'msg-123', dryRun: false })
    ).rejects.toThrow('rewind boom');

    // finally ran despite the rejection
    expect(mockClose).toHaveBeenCalled();
  });
});

describe('mid-turn steering (ChatEngine.steer)', () => {
  let service: ChatService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ChatService({ workingDirectory: '/test/path' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects when idle, delivers onto the live prompt queue mid-turn, rejects again after the result', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');

    // Turn stalls after init until the test releases it — the steer must land
    // inside that window.
    let releaseResult!: () => void;
    const midTurnGate = new Promise<void>((resolve) => { releaseResult = resolve; });
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'steer-session' };
        await midTurnGate;
        yield {
          type: 'result',
          subtype: 'success',
          result: 'Done',
          session_id: 'steer-session',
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

    // Idle (no turn yet) — steering must refuse rather than park a message
    // that would leak into the NEXT turn's prompt.
    await expect(service.steer('too early')).rejects.toThrow('no turn in flight');

    const sendPromise = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    // Let the pump enter the turn (past the prompt push, parked on the gate).
    await new Promise((resolve) => setTimeout(resolve, 0));

    await service.steer('actually, use pnpm');

    // The steered message rides the SAME AsyncIterable prompt handed to query()
    // — that channel is what the SDK folds into the running turn. The mock
    // never consumes it, so both this turn's opener and the steer are queued.
    const promptArg = (vi.mocked(query).mock.calls[0][0] as { prompt: AsyncIterable<{ message: { content: unknown } }> }).prompt;
    const promptIterator = promptArg[Symbol.asyncIterator]();
    const opener = await promptIterator.next();
    const steered = await promptIterator.next();
    expect(opener.value.message.content).toBe('first prompt');
    expect(steered.value.message.content).toBe('actually, use pnpm');

    releaseResult();
    await sendPromise;

    // Turn boundary passed — the gate closes again.
    await expect(service.steer('too late')).rejects.toThrow('no turn in flight');
  });

  // ── Story BS-26 ────────────────────────────────────────────────────────────
  // A fake engine that behaves like the probed one (sdk-upstream-issues §34):
  // it reads OUR prompt queue, hands every planted id back as command_lifecycle,
  // and runs a message that arrived while it was busy as its own turn after the
  // current result. `gates[n]` holds the n-th message's generation open.
  type PromptMsg = { uuid?: string; message: { content: unknown } };
  // RU-01.2.1 v2 verify18 #43: `cancel` answers the engine's queue cancel (cancel_async_message)
  // — an accepted one is never run, and its `cancelled` lifecycle comes before the next result.
  // verify19 #43 신규-T: `cancelAnswer` holds the cancel's answer back (the engine acts on it at once).
  function fakeEngine(gates: Array<Promise<void> | undefined>, opts: { errorFirst?: boolean; cancel?: (uuid: string) => boolean; cancelAnswer?: Promise<void> } = {}) {
    const seen: PromptMsg[] = [];
    const cancelCalls: string[] = [];
    const cancelled = new Set<string>();
    const cancelledUnannounced: string[] = [];
    const install = async () => {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      vi.mocked(query).mockImplementation(((args: { prompt: AsyncIterable<PromptMsg> }) => ({
        [Symbol.asyncIterator]: async function* () {
          const input = args.prompt[Symbol.asyncIterator]();
          for (let n = 0; ; n++) {
            const next = await input.next();
            if (next.done) return;
            const m = next.value;
            if (m.uuid && cancelled.has(m.uuid)) { n--; continue; }
            seen.push(m);
            yield { type: 'command_lifecycle', command_uuid: m.uuid, state: 'queued' };
            yield { type: 'command_lifecycle', command_uuid: m.uuid, state: 'started' };
            await gates[n];
            for (const u of cancelledUnannounced.splice(0)) yield { type: 'command_lifecycle', command_uuid: u, state: 'cancelled' };
            yield { type: 'assistant', message: { content: [{ type: 'text', text: `reply-${n}` }] } };
            const isError = opts.errorFirst === true && n === 0;
            yield {
              type: 'result',
              subtype: isError ? 'error_during_execution' : 'success',
              result: `reply-${n}`,
              session_id: 'steer-session',
              uuid: `msg-${n}`,
              user_message_uuid: m.uuid,
              is_error: isError,
              usage: { input_tokens: 1, output_tokens: 1 },
              total_cost_usd: 0,
            };
            yield { type: 'command_lifecycle', command_uuid: m.uuid, state: 'completed' };
          }
        },
        interrupt: vi.fn(),
        setPermissionMode: vi.fn(),
        close: vi.fn(),
        cancelAsyncMessage: async (uuid: string) => {
          cancelCalls.push(uuid);
          const accepted = opts.cancel?.(uuid) ?? false;
          if (accepted) { cancelled.add(uuid); cancelledUnannounced.push(uuid); }
          await opts.cancelAnswer;
          return accepted;
        },
      })) as unknown as typeof query);
    };
    return { seen, install, cancelCalls };
  }

  function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    return { promise, release };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('BS-26 — plants a fresh id on each steer and holds the turn until the engine has run it, relaying it on the same callbacks', async () => {
    const turn1 = gate();
    const engine = fakeEngine([turn1.promise]);
    await engine.install();
    const onComplete = vi.fn();
    const onTextChunk = vi.fn();

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete, onTextChunk });
    await settle();
    await service.steer('also do X');
    turn1.release();
    const response = await send;

    // The steer rode the prompt queue with its own planted id.
    expect(engine.seen).toHaveLength(2);
    expect(engine.seen[1].message.content).toBe('also do X');
    expect(engine.seen[1].uuid).toEqual(expect.any(String));
    expect(engine.seen[1].uuid).not.toBe(engine.seen[0].uuid);
    // The turn did NOT end at the first result: the steer's own turn streamed
    // through this send and its result ended it — exactly once.
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(response.id).toBe('msg-1');
    expect(onTextChunk).toHaveBeenCalledWith(expect.objectContaining({ content: 'reply-1' }));
    expect(service.lastTurnTrackerHoldExpired).toBe(false);
  });

  it('BS-26 AC10 — on a resident engine the window is sealed after EVERY turn and reopened only by the next prompt push', async () => {
    const turn2 = gate();
    const engine = fakeEngine([undefined, turn2.promise]);
    await engine.install();
    service.setResident(true);

    await service.sendMessageWithCallbacks('turn one', { onComplete: vi.fn() });
    // Formerly the gate stayed open from here on: the generator finally that
    // lowered it never ran on a resident engine.
    await expect(service.steer('between turns')).rejects.toThrow('no turn in flight');

    const send2 = service.sendMessageWithCallbacks('turn two', { onComplete: vi.fn() });
    await settle();
    // Story BS-32: steer() now resolves with the id it planted.
    await expect(service.steer('during turn two')).resolves.toMatch(/^[0-9a-f-]{36}$/);
    turn2.release();
    await send2;

    await expect(service.steer('after turn two')).rejects.toThrow('no turn in flight');
    expect(engine.seen.map((m) => m.message.content)).toEqual(['turn one', 'turn two', 'during turn two']);
    await service.close();
  });

  it('BS-26 AC7 — an error result with a steer still queued ends the turn but flags the resident engine for eviction', async () => {
    const turn1 = gate();
    const engine = fakeEngine([turn1.promise], { errorFirst: true });
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('queued behind an error');
    turn1.release();
    const response = await send;

    expect(response.isError).toBe(true);
    expect(service.lastTurnTrackerHoldExpired).toBe(true);
    await expect(service.steer('after the error')).rejects.toThrow('no turn in flight');
    await service.close();
  });

  // RU-01.1.1 v2 #13: the stop reaches the turn's hold. Here the hold is the steer
  // hold (the engine took the steer and went quiet running it, 30s grace); the
  // interrupt the stop sends makes the engine say nothing, so only the hold hearing
  // the stop ends the turn before the grace — formerly the stop's reach deadline
  // promoted it to a hard stop.
  it('RU-01.1.1 v2 #13 — interrupt() ends a turn parked in a background hold at once and flags the engine for eviction', async () => {
    const turn1 = gate();
    const never = new Promise<void>(() => {});
    const engine = fakeEngine([turn1.promise, never]);
    await engine.install();
    service.setResident(true);
    const onComplete = vi.fn();

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete });
    await settle();
    await service.steer('run this too');
    turn1.release();
    // The engine has taken the steer and is now silent inside the hold.
    await vi.waitFor(() => expect(engine.seen).toHaveLength(2));
    await settle();

    await service.interrupt();
    const response = await Promise.race([
      send,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('still holding after 1000ms')), 1000)),
    ]);

    expect(response.id).toBe('msg-0'); // the held result
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(service.lastTurnTrackerHoldExpired).toBe(true); // the hold's read was left parked
    await service.close();
  });

  // RU-01.1.1 v2 #13-②: a stop that ends a LEDGER hold (the engine's Stop hook
  // reported a background task) used to leave the hold's engine read parked, so the
  // engine had to be evicted. The read now goes to the engine's next turn: the
  // engine stays, the hold's late follow-up is dropped by that turn's anchor gate,
  // and the next turn gets its own answer.
  it('RU-01.1.1 v2 #13-② — a stop ending a ledger hold keeps the engine; the next turn continues the read and gets its own answer', async () => {
    const followUp = gate();
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    type Hooks = Record<string, Array<{ hooks: Array<(input: unknown) => Promise<unknown>> }>>;
    let readsInFlight = 0;
    let maxReadsInFlight = 0;
    vi.mocked(query).mockImplementation(((args: { prompt: AsyncIterable<PromptMsg>; options: { hooks: Hooks } }) => {
      const input = args.prompt[Symbol.asyncIterator]();
      const stop = (tasks: unknown[]) => args.options.hooks.Stop[0].hooks[0]({ hook_event_name: 'Stop', background_tasks: tasks });
      const result = (n: number, m: PromptMsg, text: string) => ({
        type: 'result', subtype: 'success', result: text, session_id: 'hold-session', uuid: `msg-${n}`,
        user_message_uuid: m.uuid, is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0,
      });
      async function* engine() {
        const first = (await input.next()).value as PromptMsg;
        yield { type: 'command_lifecycle', command_uuid: first.uuid, state: 'queued' };
        yield { type: 'command_lifecycle', command_uuid: first.uuid, state: 'started' };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'started the job' }] } };
        await stop([{ id: 'bg1', type: 'local_bash', status: 'running', description: 'job' }]);
        yield result(0, first, 'started the job');
        // The background job finishes after the stop: its follow-up belongs to turn one.
        await followUp.promise;
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'late follow-up' }] } };
        await stop([]);
        yield result(1, first, 'late follow-up');
        const second = (await input.next()).value as PromptMsg;
        yield { type: 'command_lifecycle', command_uuid: second.uuid, state: 'queued' };
        yield { type: 'command_lifecycle', command_uuid: second.uuid, state: 'started' };
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'turn two answer' }] } };
        await stop([]);
        yield result(2, second, 'turn two answer');
        await new Promise<void>(() => {});
      }
      const it = engine();
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            maxReadsInFlight = Math.max(maxReadsInFlight, ++readsInFlight);
            return it.next().finally(() => { readsInFlight--; });
          },
          return: (v?: unknown) => it.return(v as undefined),
        }),
        interrupt: vi.fn(),
        setPermissionMode: vi.fn(),
        close: vi.fn(),
      };
    }) as unknown as typeof query);
    service.setResident(true);

    const onBackgroundState = vi.fn();
    const send1 = service.sendMessageWithCallbacks('start a job', { onComplete: vi.fn(), onBackgroundState });
    await vi.waitFor(() => expect(onBackgroundState).toHaveBeenCalledWith(expect.objectContaining({ waiting: true })));
    await service.interrupt();
    const response1 = await send1;

    expect(response1.id).toBe('msg-0'); // the held result
    // The engine stays: nothing is left parked that the next turn could lose.
    expect(service.lastTurnTrackerHoldExpired).toBe(false);
    expect(service.isLive()).toBe(true);

    followUp.release();
    await settle();
    const onTextChunk = vi.fn();
    const response2 = await service.sendMessageWithCallbacks('next question', { onComplete: vi.fn(), onTextChunk });

    expect(response2.id).toBe('msg-2');
    expect(response2.content).toBe('turn two answer');
    // The late follow-up reached the next turn through the handed-over read and was
    // dropped there as turn one's — it is not shown as turn two's.
    expect(onTextChunk).not.toHaveBeenCalledWith(expect.objectContaining({ content: 'late follow-up' }));
    // The read in flight at the stop was continued, never raced by a second one.
    expect(maxReadsInFlight).toBe(1);
    await service.close();
  });

  // ── Story BS-32 ────────────────────────────────────────────────────────────
  // The fake engine above reads its queue one message at a time, so a steer
  // pushed while `gates[0]` holds the turn is exactly "accepted, never taken".
  const CLIENT_ID = '0b5c9d3e-7f41-4a8e-9c2d-1e6f3a4b5c6d';

  it('BS-32 AC7 — plants a well-formed client id, and mints a fresh one for a malformed or already-pending id', async () => {
    const turn1 = gate();
    const engine = fakeEngine([turn1.promise]);
    await engine.install();

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await expect(service.steer('mine', CLIENT_ID)).resolves.toBe(CLIENT_ID);
    const dup = await service.steer('same id again', CLIENT_ID);
    const bad = await service.steer('malformed id', 'not-a-uuid');
    expect(dup).not.toBe(CLIENT_ID);
    expect(bad).not.toBe('not-a-uuid');
    expect(bad).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    turn1.release();
    await send;

    expect(engine.seen.slice(1).map((m) => m.uuid)).toEqual([CLIENT_ID, dup, bad]);
    await service.close();
  });

  it('BS-32 AC3 — a fresh engine\'s first turn counts an untaken steer once the turn\'s own carrier was seen; a taken one is not counted', async () => {
    const turn1 = gate();
    const steerTurn = gate();
    const engine = fakeEngine([turn1.promise, steerTurn.promise]);
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    expect(service.queuedSteerCount()).toBe(0);
    await service.steer('queued', CLIENT_ID);
    expect(service.queuedSteerCount()).toBe(1);

    // The engine takes it as its own follow-up turn (`started`) — no longer queued.
    turn1.release();
    // Past the result's Stop-snapshot grace, the engine reads the steer and starts it.
    await vi.waitFor(() => expect(engine.seen).toHaveLength(2), { timeout: 2_000 });
    await settle();
    expect(service.queuedSteerCount()).toBe(0);
    steerTurn.release();
    await send;
    await service.close();
  });

  it('BS-32 AC6 — close() moves only the untaken steers to the dropped list before emptying the ledger; the later seal finds 0 and the list survives', async () => {
    const turn1 = gate();
    const engine = fakeEngine([turn1.promise]);
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('stop me', CLIENT_ID);
    // The hard stop: the engine closes while the turn still runs.
    await service.close();
    turn1.release();
    await send.catch(() => {});

    expect(service.lastTurnTrackerHoldExpired).toBe(false); // the seal saw an empty ledger
    expect(service.takeDroppedSteers()).toEqual([{ id: CLIENT_ID, content: 'stop me' }]);
    expect(service.takeDroppedSteers()).toEqual([]); // reading empties it
  });

  it('BS-32 AC4/AC11 — a steer the engine already took is not reported dropped when the engine closes', async () => {
    const turn1 = gate();
    const steerTurn = gate();
    const engine = fakeEngine([turn1.promise, steerTurn.promise]);
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('already running', CLIENT_ID);
    turn1.release();
    await vi.waitFor(() => expect(engine.seen).toHaveLength(2), { timeout: 2_000 }); // the steer's own turn has started
    await settle();
    await service.close();
    steerTurn.release();
    await send.catch(() => {});

    expect(service.takeDroppedSteers()).toEqual([]);
  });

  it('BS-32 AC6 — an error-result seal and the later close record one steer once', async () => {
    const turn1 = gate();
    // RU-01.1.1 v2 #22: the seal asks the engine to withdraw the queued steer — an
    // untaken one is still on the engine's queue, so the engine withdraws it.
    const engine = fakeEngine([turn1.promise], { errorFirst: true, cancel: () => true });
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('queued behind an error', CLIENT_ID);
    turn1.release();
    await send;
    await service.close(); // the eviction BS-26 AC7 asks for

    expect(service.takeDroppedSteers()).toEqual([{ id: CLIENT_ID, content: 'queued behind an error' }]);
  });

  // RU-01.1.1 v2 #22: "no `started` seen" is not "will not run" — the steer is on the
  // engine's input, and the seal's eviction does not take it back. The seal asks the
  // engine (as the stop path does): only a withdrawn steer is reported dropped.
  it('RU-01.1.1 v2 #22 — the seal asks the engine to withdraw a queued steer; one it refuses (already taken) is not handed back as dropped', async () => {
    const turn1 = gate();
    const engine = fakeEngine([turn1.promise], { errorFirst: true, cancel: () => false });
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('the engine already took me', CLIENT_ID);
    turn1.release();
    await send;

    expect(engine.cancelCalls).toEqual([CLIENT_ID]);
    expect(service.takeDroppedSteers()).toEqual([]);
    expect(service.lastTurnUnansweredSteers).toBe(1); // taken, and this turn never answers it
    expect(service.lastTurnTrackerHoldExpired).toBe(true); // still evicted (BS-26 AC7)
    await service.close(); // the eviction: a taken steer is not captured as dropped either
    expect(service.takeDroppedSteers()).toEqual([]);
  });

  it('BS-32 fail-open — a turn that never saw the carrier counts no queued steer and drops nothing on close', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(query).mockReturnValue({
      [Symbol.asyncIterator]: async function* () {
        yield { type: 'init', session_id: 'steer-session' };
        await held;
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    } as unknown as ReturnType<typeof query>);
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('unmatched', CLIENT_ID);
    expect(service.queuedSteerCount()).toBe(0);
    await service.close();
    release();
    await send.catch(() => {});

    expect(service.takeDroppedSteers()).toEqual([]);
  });

  // ── RU-01.2.1 v2 verify18 #43 ──────────────────────────────────────────────
  // A turn-ending refusal is the engine's own interrupt, after which it runs what is still
  // queued; the steers are withdrawn from the engine's queue first (probe-bs26 d5).
  it('verify18 #43 — a withdrawn steer is never run, is reported dropped once, and keeps the engine resident', async () => {
    const turn1 = gate();
    const engine = fakeEngine([turn1.promise], { errorFirst: true, cancel: () => true });
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('withdraw me', CLIENT_ID);
    expect(service.queuedSteerCount()).toBe(1);
    await service.withdrawQueuedSteers();
    expect(engine.cancelCalls).toEqual([CLIENT_ID]);
    expect(service.queuedSteerCount()).toBe(0);
    // The refusal's interrupt: the engine's error result, its `cancelled` lifecycle for the steer first.
    turn1.release();
    await send;
    await settle();

    expect(engine.seen.map((m) => m.uuid)).not.toContain(CLIENT_ID);
    // Read as consumed, the `cancelled` lifecycle would have lost the steer's text.
    expect(service.takeDroppedSteers()).toEqual([{ id: CLIENT_ID, content: 'withdraw me' }]);
    // Nothing is left queued in the engine, so it is not evicted (BS-26 AC7 needs no eviction).
    expect(service.lastTurnTrackerHoldExpired).toBe(false);
    await service.close();
    expect(service.takeDroppedSteers()).toEqual([]);
  });

  it('verify18 #43 — a steer the engine will not withdraw stays queued, and a taken one is not asked about', async () => {
    const turn1 = gate();
    const engine = fakeEngine([turn1.promise], { cancel: () => false });
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('keep me', CLIENT_ID);
    await service.withdrawQueuedSteers();
    expect(engine.cancelCalls).toEqual([CLIENT_ID]);
    expect(service.queuedSteerCount()).toBe(1);
    expect(service.takeDroppedSteers()).toEqual([]);
    // The engine takes it as its follow-up turn: nothing untaken is left to withdraw.
    turn1.release();
    await vi.waitFor(() => expect(engine.seen).toHaveLength(2), { timeout: 2_000 });
    await settle();
    await service.withdrawQueuedSteers();
    expect(engine.cancelCalls).toEqual([CLIENT_ID]);
    await service.close();
    await send.catch(() => {});
  });

  // ── RU-01.2.1 v2 verify19 #43 신규-T ───────────────────────────────────────
  // An engine slower than the bound still withdraws the steer: its late `cancelled`
  // lifecycle must not read as consumed and lose the text.
  it('verify19 #43 신규-T — a withdraw the engine answers after the bound stays withdrawn and is reported dropped', async () => {
    const turn1 = gate();
    const answer = gate();
    const engine = fakeEngine([turn1.promise], { errorFirst: true, cancel: () => true, cancelAnswer: answer.promise });
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('slow withdraw', CLIENT_ID);
    await service.withdrawQueuedSteers();
    expect(engine.cancelCalls).toEqual([CLIENT_ID]);
    expect(service.queuedSteerCount()).toBe(0);
    turn1.release();
    await send;
    await settle();
    answer.release();
    await settle();

    expect(engine.seen.map((m) => m.uuid)).not.toContain(CLIENT_ID);
    expect(service.takeDroppedSteers()).toEqual([{ id: CLIENT_ID, content: 'slow withdraw' }]);
    await service.close();
  }, 10_000);

  it('verify19 #43 신규-T — a refusal that comes after the bound still puts the steer back on the ledger', async () => {
    const turn1 = gate();
    const answer = gate();
    const engine = fakeEngine([turn1.promise], { cancel: () => false, cancelAnswer: answer.promise });
    await engine.install();
    service.setResident(true);

    const send = service.sendMessageWithCallbacks('first prompt', { onComplete: vi.fn() });
    await settle();
    await service.steer('keep me late', CLIENT_ID);
    await service.withdrawQueuedSteers();
    expect(service.queuedSteerCount()).toBe(0);
    answer.release();
    await settle();
    expect(service.queuedSteerCount()).toBe(1);
    expect(service.takeDroppedSteers()).toEqual([]);
    turn1.release();
    await service.close();
    await send.catch(() => {});
  }, 10_000);
});

describe('inactivity activity signal (RU-01.1.1 v2 #11)', () => {
  const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** An engine that sends `before`, then goes silent until released, then ends the turn. */
  async function frozenEngine(before: Array<Record<string, unknown>>) {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    let release!: () => void;
    const thawed = new Promise<void>((r) => { release = r; });
    vi.mocked(query).mockReturnValue({
      [Symbol.asyncIterator]: async function* () {
        for (const m of before) yield m;
        await thawed;
        yield { type: 'result', subtype: 'success', result: 'A', session_id: 's', uuid: 'turn-1', is_error: false, usage, total_cost_usd: 0.001 };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    } as unknown as ReturnType<typeof query>);
    const activity: string[] = [];
    const service = new ChatService({ workingDirectory: '/test/path' });
    const send = service.sendMessageWithCallbacks('hi', { onComplete: vi.fn(), onError: vi.fn() }, {}, undefined, (t) => activity.push(t));
    return {
      activity,
      // The turn end runs short real-time graces (Stop snapshot), so time keeps moving.
      finish: async () => {
        release();
        let settled = false;
        void send.catch(() => {}).finally(() => { settled = true; });
        for (let i = 0; i < 100 && !settled; i++) await vi.advanceTimersByTimeAsync(1_000);
        expect(settled).toBe(true);
      },
    };
  }

  it('reports nothing while a frozen engine leaves the stream pending', async () => {
    const engine = await frozenEngine([{ type: 'system', subtype: 'init', session_id: 's' }]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // Only the message the engine actually sent — a pending next() is not life, so
    // the browser path's inactivity timeout is no longer reset forever.
    expect(engine.activity).toEqual(['system']);
    await engine.finish();
  });

  it('keeps a declared compaction alive, but only up to the ceiling', async () => {
    const engine = await frozenEngine([
      { type: 'system', subtype: 'init', session_id: 's' },
      { type: 'system', subtype: 'status', status: 'compacting', session_id: 's' },
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(engine.activity).toEqual(['system', 'system', 'compacting-keepalive']);
    await vi.advanceTimersByTimeAsync(COMPACTION_LIVENESS_CEILING_MS + 5 * 60_000);
    const keepalives = engine.activity.filter((t) => t === 'compacting-keepalive').length;
    expect(keepalives).toBe(COMPACTION_LIVENESS_CEILING_MS / 30_000);
    await engine.finish();
  });

  it('stops the keepalive once the engine says compaction is over', async () => {
    const engine = await frozenEngine([
      { type: 'system', subtype: 'status', status: 'compacting', session_id: 's' },
      { type: 'system', subtype: 'status', status: null, session_id: 's' },
    ]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(engine.activity).toEqual(['system', 'system']);
    await engine.finish();
  });

  // RU-01.1.1 v2 verify5 신규-D: a configured hook runs with the engine silent.
  it('asks the engine to declare its hooks', async () => {
    const engine = await frozenEngine([{ type: 'system', subtype: 'init', session_id: 's' }]);
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const options = (vi.mocked(query).mock.calls[0][0] as { options: Record<string, unknown> }).options;
    expect(options.includeHookEvents).toBe(true);
    await engine.finish();
  });

  it('keeps a declared hook alive until its response, but only up to the ceiling', async () => {
    const engine = await frozenEngine([
      { type: 'system', subtype: 'init', session_id: 's' },
      { type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_name: 'Stop', hook_event: 'Stop', session_id: 's' },
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(engine.activity).toEqual(['system', 'system', 'hook-keepalive']);
    await vi.advanceTimersByTimeAsync(HOOK_LIVENESS_CEILING_MS + 5 * 60_000);
    const keepalives = engine.activity.filter((t) => t === 'hook-keepalive').length;
    expect(keepalives).toBe(HOOK_LIVENESS_CEILING_MS / 30_000);
    await engine.finish();
  });

  it('stops the hook keepalive once the engine reports the hook done', async () => {
    const engine = await frozenEngine([
      { type: 'system', subtype: 'hook_started', hook_id: 'h1', hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', session_id: 's' },
      { type: 'system', subtype: 'hook_response', hook_id: 'h1', hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', outcome: 'success', session_id: 's' },
    ]);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(engine.activity).toEqual(['system', 'system']);
    await engine.finish();
  });
});

describe('startup refusal eviction (RU-01.2.1 v2 #45)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a turn the engine refused to start flags the resident engine for eviction', async () => {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    // Measured on 0.3.322 (verify25 B): the zeroed startup-failure result, then the
    // engine exits — the query object stays, so isLive() alone still reads true.
    const mockIterator = {
      [Symbol.asyncIterator]: async function* () {
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          result: '',
          session_id: 'refused-session',
          uuid: 'msg-refused',
          is_error: true,
          errors: ['Configuration error in /home/u/.claude.json: JSON Parse error'],
          num_turns: 0,
          startup_failure_reason: 'config_file_invalid',
        };
      },
      interrupt: vi.fn(),
      setPermissionMode: vi.fn(),
      close: vi.fn(),
    };
    vi.mocked(query).mockReturnValue(mockIterator as unknown as ReturnType<typeof query>);
    const service = new ChatService({ workingDirectory: '/test/path' });
    service.setResident(true);

    const response = await service.sendMessageWithCallbacks('hi', { onComplete: vi.fn() });

    expect(response.startupFailure?.reason).toBe('config_file_invalid');
    expect(service.isLive()).toBe(true);
    expect(service.lastTurnTrackerHoldExpired).toBe(true);
    await service.close();
  });
});
