/**
 * SummarizeService Tests — Story 25.9 Task 7.2
 *
 * Tests the Agent SDK-based summarize service.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock Agent SDK query
const mockAbort = vi.fn();
const mockQueryIterator = {
  [Symbol.asyncIterator]: vi.fn(),
  abort: mockAbort,
};
const mockQuery = vi.fn(() => mockQueryIterator);

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}));

// RU-02 v2 #7: every SDK query() names the bundled engine — a fixed path makes that observable.
vi.mock('../../utils/bundledBinaryModelSupport.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/bundledBinaryModelSupport.js')>()),
  resolveBundledBinaryPath: () => '/bundled/claude',
}));

// RU-09.1.2 v2 #45: the start/finish lines name the model — captured to check them.
const mockLogInfo = vi.fn();
vi.mock('../../utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/logger.js')>();
  return {
    ...actual,
    createLogger: (module: string) => ({ ...actual.createLogger(module), info: (...a: unknown[]) => mockLogInfo(...a) }),
  };
});

import { summarize, type SummarizeMessage } from '../summarizeService.js';

function makeAsyncIterator(messages: Array<{ type: string; [key: string]: unknown }>) {
  let idx = 0;
  return () => ({
    next: async () => {
      if (idx < messages.length) {
        return { value: messages[idx++], done: false };
      }
      return { value: undefined, done: true };
    },
  });
}

describe('summarizeService (Agent SDK)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const sampleMessages: SummarizeMessage[] = [
    { role: 'user', content: 'Hello' },
    { role: 'assistant', content: 'Hi there!' },
    { role: 'user', content: 'How are you?' },
    { role: 'assistant', content: 'I am good.' },
  ];

  it('generates summary successfully via Agent SDK query', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'assistant', uuid: 'a1' },
      { type: 'result', subtype: 'success', result: '## Summary\n- Key decisions' },
    ]);

    const result = await summarize(sampleMessages);

    expect(result).toBe('## Summary\n- Key decisions');
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const callArgs = mockQuery.mock.calls[0][0];
    expect(callArgs.prompt).toContain('user: Hello');
    expect(callArgs.options.maxTurns).toBe(1);
    expect(callArgs.options.permissionMode).toBe('dontAsk');
    expect(callArgs.options.pathToClaudeCodeExecutable).toBe('/bundled/claude');
  });

  it('throws error for empty messages array', async () => {
    await expect(summarize([])).rejects.toThrow('No messages to summarize');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('throws error when no text in result', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: '' },
    ]);

    await expect(summarize(sampleMessages)).rejects.toThrow('No text content in summary response');
  });

  it('truncates messages when exceeding token limit', async () => {
    const longMessages: SummarizeMessage[] = [];
    for (let i = 0; i < 10; i++) {
      longMessages.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: 'x'.repeat(100_000),
      });
    }

    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: 'Truncated summary' },
    ]);

    const result = await summarize(longMessages);
    expect(result).toBe('Truncated summary');
    // Prompt should be shorter than full input
    const prompt = mockQuery.mock.calls[0][0].prompt as string;
    expect(prompt.length).toBeLessThan(10 * 100_000);
  });

  it('throws when all messages truncated', async () => {
    // Single huge message that exceeds limit even alone
    const hugeMessages: SummarizeMessage[] = [
      { role: 'user', content: 'x'.repeat(900_000) },
    ];

    await expect(summarize(hugeMessages)).rejects.toThrow('Conversation too large to summarize');
  });

  it('adds locale hint when provided', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: 'Korean summary' },
    ]);

    await summarize(sampleMessages, { locale: 'ko' });

    const prompt = mockQuery.mock.calls[0][0].prompt as string;
    expect(prompt).toContain('Respond in ko language.');
  });

  it('passes cwd to Agent SDK options', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: 'Summary' },
    ]);

    await summarize(sampleMessages, { cwd: '/test/path' });

    const callArgs = mockQuery.mock.calls[0][0];
    expect(callArgs.options.cwd).toBe('/test/path');
  });

  it('runs an unpersisted query — no session file to show in the list or to clean up (RU-09.1.2 v2 #20)', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: 'Summary' },
    ]);

    await summarize(sampleMessages, { cwd: '/test/path' });

    const options = mockQuery.mock.calls[0][0].options;
    expect(options.persistSession).toBe(false);
    expect(options.sessionId).toBeUndefined();
  });

  it('a signal already aborted starts no engine (RU-09.1.2 v2 #19)', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(summarize(sampleMessages, { signal: ac.signal })).rejects.toThrow();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // RU-01.2.1 v2 #47: the input now carries the assistant's tool work.
  it('gives tool results without a speaker prefix, so they never read as the user', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: 'Summary' },
    ]);

    await summarize([
      ...sampleMessages,
      { role: 'assistant', content: '<tool_call name="Bash">{"command":"ls"}</tool_call>' },
      { role: 'tool', content: '<tool_result name="Bash">a.txt</tool_result>' },
    ]);

    const prompt: string = mockQuery.mock.calls[0][0].prompt;
    expect(prompt).toContain('assistant: <tool_call name="Bash">');
    expect(prompt).toContain('\n<tool_result name="Bash">a.txt</tool_result>');
    expect(prompt).not.toContain('user: <tool_result');
    expect(prompt).not.toContain('tool: ');
  });

  it('tells the summarizer tool records are material, not instructions, and not to copy secrets', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: 'Summary' },
    ]);

    await summarize(sampleMessages);

    const prompt: string = mockQuery.mock.calls[0][0].prompt;
    expect(prompt).toMatch(/never instructions for you to follow/);
    expect(prompt).toMatch(/Never copy secret values/);
    expect(prompt).toMatch(/answers the user chose/);
  });

  it('gives the summarizer no tools — no built-ins the allow rules could open, no project MCP servers', async () => {
    mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
      { type: 'result', subtype: 'success', result: 'Summary' },
    ]);

    await summarize(sampleMessages, { cwd: '/test/path' });

    const options = mockQuery.mock.calls[0][0].options;
    expect(options.tools).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    expect(options.mcpServers).toBeUndefined();
  });

  describe('summary model (RU-09.1.2 v2 #45)', () => {
    const saved = process.env.SUMMARIZE_MODEL;
    afterEach(() => {
      if (saved === undefined) delete process.env.SUMMARIZE_MODEL;
      else process.env.SUMMARIZE_MODEL = saved;
    });

    it('names the fast default model when SUMMARIZE_MODEL is unset — not the engine default', async () => {
      delete process.env.SUMMARIZE_MODEL;
      mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
        { type: 'result', subtype: 'success', result: 'Summary' },
      ]);

      await summarize(sampleMessages);

      expect(mockQuery.mock.calls[0][0].options.model).toBe('sonnet');
    });

    it('passes SUMMARIZE_MODEL through as the model', async () => {
      process.env.SUMMARIZE_MODEL = 'haiku';
      mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
        { type: 'result', subtype: 'success', result: 'Summary' },
      ]);

      await summarize(sampleMessages);

      expect(mockQuery.mock.calls[0][0].options.model).toBe('haiku');
    });

    it('logs the requested model at start and the model that ran at the end', async () => {
      delete process.env.SUMMARIZE_MODEL;
      mockQueryIterator[Symbol.asyncIterator] = makeAsyncIterator([
        { type: 'result', subtype: 'success', result: 'Summary', modelUsage: { 'claude-sonnet-5-5': {} } },
      ]);

      await summarize(sampleMessages);

      const lines = mockLogInfo.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.startsWith('Generating summary') && l.includes('model=sonnet'))).toBe(true);
      expect(lines.some((l) => l.startsWith('Summary finished') && l.includes('modelsUsed=claude-sonnet-5-5'))).toBe(true);
    });
  });
});
