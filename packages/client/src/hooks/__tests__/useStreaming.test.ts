/**
 * useStreaming Hook Tests
 * [Source: Story 4.5 - Task 11, Story 4.8 - Task 4]
 */

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useStreaming } from '../useStreaming';
import { useChatStore } from '../../stores/chatStore';
import { useMessageStore, getCanonicalBaseline, setCanonicalBaseline } from '../../stores/messageStore';
import { useSessionStore } from '../../stores/sessionStore';
import { createMockSocket } from '../../test-utils/mockSocket';
import * as socketModule from '../../services/socket';
import i18n from '../../i18n';

// Mock the socket module
vi.mock('../../services/socket', () => ({
  getSocket: vi.fn(),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

describe('useStreaming', () => {
  let mockSocket: ReturnType<typeof createMockSocket>;

  beforeEach(() => {
    // Create a fresh mock socket for each test
    mockSocket = createMockSocket();
    vi.mocked(socketModule.getSocket).mockReturnValue(mockSocket as unknown as ReturnType<typeof socketModule.getSocket>);

    // Mock requestAnimationFrame for frame-based chunk coalescing.
    // Use queueMicrotask to schedule the callback asynchronously but before
    // the next macrotask, avoiding the return-value race with frameRequestId.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0));
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    // Reset store states
    useChatStore.getState().resetCodexSessionState();
    useChatStore.setState({
      isStreaming: false,
      streamingSessionId: null,
      streamingMessageId: null,
      streamingSegments: [],
      streamingStartedAt: null,
      generationProgress: null,
      streamingEngineMode: null,
      rekeyedSessionId: null,
      currentSessionProvider: 'claude',
      compactionPhase: null,
      isSessionLocked: false,
      selectedModel: '',
      modelTouched: false,
      selectedEffort: undefined,
      effortTouched: false,
    });
    useMessageStore.setState({
      messages: [],
      currentProjectSlug: 'test-project',
      currentSessionId: 'session-1',
      loadState: null,
      isLoading: false,
      error: null,
      historyProgress: 0,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('message:chunk event', () => {
    it('starts streaming on first chunk', async () => {
      renderHook(() => useStreaming());

      // Simulate first chunk
      mockSocket.trigger('message:chunk', {
        sessionId: 'session-1',
        messageId: 'msg-1',
        content: 'Hello',
        done: false,
      });
      // Drain microtask queue to flush frame buffer
      await act(async () => {});

      const state = useChatStore.getState();
      expect(state.isStreaming).toBe(true);
      expect(state.streamingSegments).toHaveLength(1);
      expect(state.streamingSegments[0]).toMatchObject({ type: 'text', content: 'Hello' });
    });

    it('appends content on subsequent chunks', async () => {
      renderHook(() => useStreaming());

      // Simulate multiple chunks
      mockSocket.trigger('message:chunk', {
        sessionId: 'session-1',
        messageId: 'msg-1',
        content: 'Hello ',
        done: false,
      });
      // Drain microtask queue to flush frame buffer
      await act(async () => {});

      mockSocket.trigger('message:chunk', {
        sessionId: 'session-1',
        messageId: 'msg-1',
        content: 'World!',
        done: false,
      });
      await act(async () => {});

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(1);
      expect(segments[0]).toMatchObject({ type: 'text', content: 'Hello World!' });
    });
  });

  describe('message:complete event', () => {
    it('updates metadata on complete but waits for stream:complete-messages to finalize', async () => {
      renderHook(() => useStreaming());

      // Start streaming
      mockSocket.trigger('message:chunk', {
        sessionId: 'session-1',
        messageId: 'msg-1',
        content: 'Hello',
        done: false,
      });
      await act(async () => {});

      expect(useChatStore.getState().isStreaming).toBe(true);

      // message:complete no longer calls completeStreaming —
      // stream:complete-messages handles finalization after JSONL flush
      mockSocket.trigger('message:complete', {
        id: 'msg-1',
        sessionId: 'session-1',
        role: 'assistant',
        content: 'Hello World!',
        timestamp: new Date(),
      });
      await act(async () => {});

      // isStreaming remains true — waiting for stream:complete-messages
      expect(useChatStore.getState().isStreaming).toBe(true);
      // streamingMessageId is updated from the completion data
      expect(useChatStore.getState().streamingMessageId).toBe('msg-1');

      // Now stream:complete-messages arrives and finalizes
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        messages: [
          { id: 'msg-1', type: 'assistant', content: 'Hello World!', timestamp: new Date().toISOString() },
        ],
      });

      expect(useChatStore.getState().isStreaming).toBe(false);
    });
  });

  describe('tool:call event', () => {
    it('adds tool segment on tool:call', async () => {
      renderHook(() => useStreaming());

      // Start streaming with some text
      mockSocket.trigger('message:chunk', {
        sessionId: 'session-1',
        messageId: 'msg-1',
        content: 'Let me check that file.',
        done: false,
      });
      await act(async () => {});

      // Tool call event
      mockSocket.trigger('tool:call', {
        id: 'tool-1',
        name: 'Read',
        input: { file_path: '/test.ts' },
      });

      const segments = useChatStore.getState().streamingSegments;
      expect(segments).toHaveLength(2);
      expect(segments[0]).toMatchObject({ type: 'text', content: 'Let me check that file.' });
      expect(segments[1]).toMatchObject({
        type: 'tool',
        toolCall: { id: 'tool-1', name: 'Read', input: { file_path: '/test.ts' } },
        status: 'pending',
      });
    });
  });

  describe('tool:result event', () => {
    it('updates tool segment status on tool:result', async () => {
      renderHook(() => useStreaming());

      // Start streaming
      mockSocket.trigger('message:chunk', {
        sessionId: 'session-1',
        messageId: 'msg-1',
        content: 'Text',
        done: false,
      });
      await act(async () => {});

      // Tool call
      mockSocket.trigger('tool:call', {
        id: 'tool-1',
        name: 'Read',
      });

      // Tool result (server sends { toolCallId, result: { success, output, error } })
      mockSocket.trigger('tool:result', {
        toolCallId: 'tool-1',
        result: { success: true, output: 'file content' },
      });

      const segments = useChatStore.getState().streamingSegments;
      const toolSeg = segments[1];
      expect(toolSeg.type).toBe('tool');
      if (toolSeg.type === 'tool') {
        expect(toolSeg.status).toBe('completed');
        expect(toolSeg.toolCall.output).toBe('file content');
      }
    });
  });

  describe('connection events', () => {
    it('aborts streaming on reconnect failure', () => {
      renderHook(() => useStreaming());

      // Start streaming
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'partial' }],
        streamingStartedAt: new Date(),
      });

      // Simulate reconnect failure
      mockSocket.simulateReconnectFailed();

      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().streamingSegments).toEqual([]);
    });
  });

  describe('keyboard shortcuts', () => {
    it('emits chat:abort when Escape is pressed during streaming', () => {
      renderHook(() => useStreaming());

      // Start streaming with text content
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'Hello' }],
        streamingStartedAt: new Date(),
      });

      // Simulate Escape key press
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
      document.dispatchEvent(event);

      // abortResponse emits chat:abort to server; actual completion happens
      // via server-sent stream:detached + stream:complete-messages
      expect(mockSocket.emit).toHaveBeenCalledWith('chat:abort');
    });

    it('does not abort when Escape is pressed while not streaming', () => {
      renderHook(() => useStreaming());

      // Ensure not streaming
      expect(useChatStore.getState().isStreaming).toBe(false);

      // Simulate Escape key press
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
      document.dispatchEvent(event);

      // State should remain unchanged
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it('emits chat:abort via Ctrl+C when no text is selected', () => {
      renderHook(() => useStreaming());

      // Start streaming
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'Partial response' }],
        streamingStartedAt: new Date(),
      });

      // Mock window.getSelection to return collapsed (no text selected)
      const mockSelection = { isCollapsed: true } as Selection;
      vi.spyOn(window, 'getSelection').mockReturnValue(mockSelection);

      // Simulate Ctrl+C
      const event = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true });
      document.dispatchEvent(event);

      // abortResponse emits chat:abort to server
      expect(mockSocket.emit).toHaveBeenCalledWith('chat:abort');

      vi.restoreAllMocks();
    });

    it('does not abort on Ctrl+C when text is selected (allows copy)', () => {
      renderHook(() => useStreaming());

      // Start streaming
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'Some content' }],
        streamingStartedAt: new Date(),
      });

      // Mock window.getSelection to return non-collapsed (text is selected)
      const mockSelection = { isCollapsed: false } as Selection;
      vi.spyOn(window, 'getSelection').mockReturnValue(mockSelection);

      // Simulate Ctrl+C
      const event = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true });
      document.dispatchEvent(event);

      // Streaming should NOT be aborted — copy behavior preserved
      expect(useChatStore.getState().isStreaming).toBe(true);
      expect(useMessageStore.getState().messages).toHaveLength(0);

      vi.restoreAllMocks();
    });

    it('does not abort on Ctrl+C when not streaming', () => {
      renderHook(() => useStreaming());

      // Not streaming
      expect(useChatStore.getState().isStreaming).toBe(false);

      // Mock no selection
      vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: true } as Selection);

      // Simulate Ctrl+C
      const event = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true });
      document.dispatchEvent(event);

      // Should remain not streaming
      expect(useChatStore.getState().isStreaming).toBe(false);

      vi.restoreAllMocks();
    });
  });

  describe('context:usage event', () => {
    it('updates chatStore contextUsage on context:usage event', () => {
      renderHook(() => useStreaming());

      const mockUsage = {
        inputTokens: 150000,
        outputTokens: 500,
        cacheReadInputTokens: 80000,
        cacheCreationInputTokens: 5000,
        totalCostUSD: 0.05,
        contextWindow: 200000,
      };

      mockSocket.trigger('context:usage', mockUsage);

      expect(useChatStore.getState().contextUsage).toEqual(mockUsage);
    });

    it('registers and cleans up context:usage listener', () => {
      const { unmount } = renderHook(() => useStreaming());

      expect(mockSocket.on).toHaveBeenCalledWith('context:usage', expect.any(Function));

      unmount();

      expect(mockSocket.off).toHaveBeenCalledWith('context:usage', expect.any(Function));
    });

    // RU-09.1.2 v2 #50 — the Claude re-entry seed does not know the cost (the
    // transcript records none): it must not claim $0 or wipe a cost already known.
    describe('a usage that does not know the cost (re-entry seed)', () => {
      const seed = {
        inputTokens: 10, outputTokens: 146, cacheReadInputTokens: 20000, cacheCreationInputTokens: 300,
        totalCostUSD: 0, costUnknown: true, contextWindow: 200000, model: 'claude-opus-4-8',
      };

      it('reconnect: keeps the live cost the screen already knows', () => {
        renderHook(() => useStreaming());
        useChatStore.setState({ contextUsage: { ...seed, costUnknown: undefined, totalCostUSD: 0.0767 } });

        act(() => mockSocket.trigger('context:usage', seed));

        const usage = useChatStore.getState().contextUsage!;
        expect(usage.totalCostUSD).toBe(0.0767);
        expect(usage.costUnknown).toBeFalsy();
      });

      it('fresh re-entry: the seed lands with its unknown mark and keeps it through mid-turn token updates', () => {
        renderHook(() => useStreaming());
        useChatStore.setState({ contextUsage: null });

        act(() => mockSocket.trigger('context:usage', seed));
        expect(useChatStore.getState().contextUsage).toMatchObject({ costUnknown: true, outputTokens: 146 });

        act(() => mockSocket.trigger('assistant:usage', { inputTokens: 50, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 21000 }));
        expect(useChatStore.getState().contextUsage?.costUnknown).toBe(true);

        act(() => mockSocket.trigger('context:estimate', { estimatedTokens: 90000, contextWindow: 200000 }));
        expect(useChatStore.getState().contextUsage?.costUnknown).toBe(true);
      });

      it('the next usage carrying the engine cost replaces the placeholder and clears the mark', () => {
        renderHook(() => useStreaming());
        useChatStore.setState({ contextUsage: null });
        act(() => mockSocket.trigger('context:usage', seed));

        act(() => mockSocket.trigger('context:usage', { ...seed, costUnknown: undefined, totalCostUSD: 0.081 }));

        const usage = useChatStore.getState().contextUsage!;
        expect(usage.totalCostUSD).toBe(0.081);
        expect(usage.costUnknown).toBeFalsy();
      });
    });
  });

  describe('context:estimate + system:compact (ring accuracy)', () => {
    const baseUsage = {
      inputTokens: 50000,
      outputTokens: 100,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      totalCostUSD: 0,
      contextWindow: 200000,
    };

    it('keeps the known contextWindow when the estimate carries the 0 sentinel (mid-turn SDK)', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ contextUsage: { ...baseUsage } });

      mockSocket.trigger('context:estimate', { estimatedTokens: 60000, contextWindow: 0 });

      const ctx = useChatStore.getState().contextUsage!;
      expect(ctx.inputTokens).toBe(60000);
      // 0 = "window not learned yet" — never wipes a known window (ring stays visible)
      expect(ctx.contextWindow).toBe(200000);
      // an estimate is a TOTAL — the split is unknown from here (display shows "estimating")
      expect(ctx.estimatedSplit).toBe(true);
    });

    it('an exact assistant:usage report clears the estimated-split state', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ contextUsage: { ...baseUsage, estimatedSplit: true } });

      mockSocket.trigger('assistant:usage', { inputTokens: 55000, outputTokens: 200, cacheCreationInputTokens: 100, cacheReadInputTokens: 6000 });

      const ctx = useChatStore.getState().contextUsage!;
      expect(ctx.estimatedSplit).toBeUndefined();
      expect(ctx.cacheReadInputTokens).toBe(6000);
    });

    it('system:compact phase start marks the compaction running without touching token counts', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ contextUsage: { ...baseUsage, inputTokens: 180000 }, compactionPhase: null });

      mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 0, phase: 'start' });

      expect(useChatStore.getState().compactionPhase).toBe('running');
      expect(useChatStore.getState().contextUsage).toEqual({ ...baseUsage, inputTokens: 180000 });
    });

    it('a MANUAL boundary zeroes the stale counts so the ring drops (grow-only guard bypass)', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({
        contextUsage: { ...baseUsage, inputTokens: 180000, cacheReadInputTokens: 5000, totalCostUSD: 1 },
        compactionPhase: 'running',
      });

      mockSocket.trigger('system:compact', { trigger: 'manual', preTokens: 185000 });

      const ctx = useChatStore.getState().contextUsage!;
      expect(ctx.inputTokens).toBe(0);
      expect(ctx.outputTokens).toBe(0);
      expect(ctx.cacheReadInputTokens).toBe(0);
      // window + cost survive the reset
      expect(ctx.contextWindow).toBe(200000);
      expect(ctx.totalCostUSD).toBe(1);
      expect(useChatStore.getState().compactionPhase).toBeNull();
    });

    it('an AUTO boundary shows the pre-compact size (mid-turn; later usage reports correct it down)', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ contextUsage: { ...baseUsage, inputTokens: 10 }, compactionPhase: null });

      mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 190000 });

      expect(useChatStore.getState().contextUsage!.inputTokens).toBe(190000);
      // The boundary is the compaction's end (RU-03.2.1 v2 verify45 신규-A).
      expect(useChatStore.getState().compactionPhase).toBe('done');
    });

    // SR-A v2 #16: the start signal and the auto boundary are ONE compaction — one line.
    it('a start followed by its auto boundary adds a single compaction line', async () => {
      renderHook(() => useStreaming());
      useChatStore.getState().startStreaming('session-1', 'msg-1');

      mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 0, phase: 'start' });
      mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 190000 });
      await act(async () => {});

      const lines = useChatStore.getState().streamingSegments.filter((s) => s.type === 'system');
      expect(lines).toHaveLength(1);
    });

    // SR-A v2 #17: Codex asks for approval before its tool item — the request ends compaction too.
    it('a permission request ends the compacting state', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().startStreaming('session-1', 'msg-1');
      useChatStore.setState({ compactionPhase: 'running' });

      mockSocket.trigger('permission:request', {
        id: 'codex-perm-c', sessionId: 'session-1', requiresApproval: true, standalone: true,
        toolCall: { id: 'codex-perm-c', name: 'command_execution', input: { command: 'ls' } },
      });

      expect(useChatStore.getState().compactionPhase).toBeNull();
    });

    it.each([
      ['a tool call after an auto compaction', [
        { event: 'system:compact', data: { trigger: 'auto', preTokens: 0, phase: 'start' } },
        { event: 'system:compact', data: { trigger: 'auto', preTokens: 190000 } },
        { event: 'tool:call', data: { id: 't1', name: 'Bash', input: { command: 'npm test' } } },
      ], 1],
      ['a manual boundary', [
        { event: 'system:compact', data: { trigger: 'manual', preTokens: 190000 } },
      ], 1],
    ])('SR-A v2 #16/#17 a replay ends in the live state — %s leaves no "compacting"', (_label, events, lines) => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      useChatStore.setState({ compactionPhase: 'running' }); // left from before the reconnect

      mockSocket.trigger('stream:buffer-replay', { sessionId: 'session-1', events });

      expect(useChatStore.getState().compactionPhase).toBeNull();
      expect(useChatStore.getState().streamingSegments.filter((s) => s.type === 'system')).toHaveLength(lines);
    });

    // RU-03.2.1 v2 verify45 신규-A: the screen holds the compaction's STAGE — running from
    // the start signal to the boundary, done (reply being rebuilt) from the boundary to the
    // next content — wherever in the turn it happens. The indicator's words read it.
    describe('compaction stage (RU-03.2.1 v2 verify45 신규-A)', () => {
      it('a mid-turn compaction after a tool card is running until its boundary, then done, then gone with content', async () => {
        renderHook(() => useStreaming());
        useChatStore.getState().startStreaming('session-1', 'msg-1');
        mockSocket.trigger('tool:call', { id: 't1', name: 'Bash', input: { command: 'sleep 330' } });

        mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 0, phase: 'start' });
        expect(useChatStore.getState().compactionPhase).toBe('running');

        mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 0 });
        expect(useChatStore.getState().compactionPhase).toBe('done');

        mockSocket.trigger('message:chunk', { sessionId: 'session-1', messageId: 'msg-1', content: 'Back.', done: false });
        await act(async () => {});
        expect(useChatStore.getState().compactionPhase).toBeNull();
      });

      it('a turn-first compaction is done at its boundary even before any reply content', async () => {
        renderHook(() => useStreaming());
        useChatStore.getState().startStreaming('session-1', 'msg-1');

        mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 0, phase: 'start' });
        expect(useChatStore.getState().compactionPhase).toBe('running');
        mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 190000 });
        await act(async () => {});

        expect(useChatStore.getState().compactionPhase).toBe('done');
        expect(useChatStore.getState().streamingSegments.filter((s) => s.type === 'system')).toHaveLength(1);
      });

      it('a boundary with no start before it (CLI shape) is a finished compaction with its one line', async () => {
        renderHook(() => useStreaming());
        useChatStore.getState().startStreaming('session-1', 'msg-1');

        mockSocket.trigger('system:compact', { trigger: 'auto', preTokens: 190000 });
        await act(async () => {});

        expect(useChatStore.getState().compactionPhase).toBe('done');
        expect(useChatStore.getState().streamingSegments.filter((s) => s.type === 'system')).toHaveLength(1);
      });

      it.each([
        ['a start alone', [
          { event: 'tool:call', data: { id: 't1', name: 'Bash', input: { command: 'sleep 330' } } },
          { event: 'system:compact', data: { trigger: 'auto', preTokens: 0, phase: 'start' } },
        ], 'running'],
        ['a start and its auto boundary', [
          { event: 'system:compact', data: { trigger: 'auto', preTokens: 0, phase: 'start' } },
          { event: 'system:compact', data: { trigger: 'auto', preTokens: 0 } },
        ], 'done'],
        ['a boundary with no start', [
          { event: 'system:compact', data: { trigger: 'auto', preTokens: 190000 } },
        ], 'done'],
      ])('a replay reaches the live stage — %s', (_label, events, phase) => {
        renderHook(() => useStreaming());
        useChatStore.getState().restoreStreaming('session-1');

        mockSocket.trigger('stream:buffer-replay', { sessionId: 'session-1', events });

        expect(useChatStore.getState().compactionPhase).toBe(phase);
        expect(useChatStore.getState().streamingSegments.filter((s) => s.type === 'system')).toHaveLength(1);
      });
    });

    // RU-01.1.1 v2 #25: a screen that missed the live manual boundary still holds the
    // pre-compact counts — the replay must drop them like the live boundary does.
    it('RU-01.1.1 v2 #25 a replayed MANUAL boundary zeroes the stale counts (window, cost kept)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      useChatStore.setState({
        contextUsage: { ...baseUsage, inputTokens: 180000, cacheReadInputTokens: 5000, totalCostUSD: 1 },
        compactionPhase: 'running',
      });

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [{ event: 'system:compact', data: { trigger: 'manual', preTokens: 185000 } }],
      });

      const ctx = useChatStore.getState().contextUsage!;
      expect(ctx.inputTokens).toBe(0);
      expect(ctx.outputTokens).toBe(0);
      expect(ctx.cacheReadInputTokens).toBe(0);
      expect(ctx.cacheCreationInputTokens).toBe(0);
      expect(ctx.contextWindow).toBe(200000);
      expect(ctx.totalCostUSD).toBe(1);
      expect(useChatStore.getState().compactionPhase).toBeNull();
    });

    it('RU-01.1.1 v2 #25 a replayed AUTO boundary leaves the ring counts alone', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      useChatStore.setState({ contextUsage: { ...baseUsage, inputTokens: 180000 } });

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [{ event: 'system:compact', data: { trigger: 'auto', preTokens: 185000 } }],
      });

      expect(useChatStore.getState().contextUsage!.inputTokens).toBe(180000);
    });

    // RU-13.6 v2 #29: the compaction line is in the app language, the same live and on replay.
    it.each([
      ['an auto start', { trigger: 'auto', preTokens: 0, phase: 'start' }, '컨텍스트 자동 압축 중...'],
      ['a manual start', { trigger: 'manual', preTokens: 0, phase: 'start' }, '컨텍스트 수동 압축 중...'],
      ['a manual boundary', { trigger: 'manual', preTokens: 190000 }, '컨텍스트 수동 압축 완료'],
    ])('RU-13.6 v2 #29 the compaction line for %s is translated, live and on replay', async (_label, data, line) => {
      await i18n.changeLanguage('ko');
      const systemLines = () => useChatStore.getState().streamingSegments.filter((s) => s.type === 'system').map((s) => (s as { message: string }).message);

      const live = renderHook(() => useStreaming());
      useChatStore.getState().startStreaming('session-1', 'msg-1');
      mockSocket.trigger('system:compact', data);
      await act(async () => {});
      expect(systemLines()).toEqual([line]);
      live.unmount();

      useChatStore.getState().restoreStreaming('session-1');
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:buffer-replay', { sessionId: 'session-1', events: [{ event: 'system:compact', data }] });
      expect(systemLines()).toEqual([line]);
    });
  });

  describe('generation:progress event (Story 32.7 — transient CLI progress)', () => {
    it('stores the progress payload on a live generation:progress event', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('generation:progress', { tokens: 246, elapsedSeconds: 6 });

      expect(useChatStore.getState().generationProgress).toEqual({ tokens: 246, elapsedSeconds: 6 });
    });

    it('registers and cleans up the generation:progress listener', () => {
      const { unmount } = renderHook(() => useStreaming());

      expect(mockSocket.on).toHaveBeenCalledWith('generation:progress', expect.any(Function));

      unmount();

      expect(mockSocket.off).toHaveBeenCalledWith('generation:progress', expect.any(Function));
    });

    it('does not restore generation:progress when replaying an INACTIVE stream (completed/aborted)', () => {
      renderHook(() => useStreaming());

      // No active stream (isStreaming stays false): a completed/aborted buffer replay must not
      // resurrect a transient counter.
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [{ event: 'generation:progress', data: { tokens: 999, elapsedSeconds: 9 } }],
      });

      expect(useChatStore.getState().generationProgress).toBeNull();
    });

    it('restores the LAST generation:progress when re-entering an active stream mid-turn', () => {
      renderHook(() => useStreaming());

      // Simulate stream:status active → restoreStreaming (server confirmed a running turn),
      // which is what leaving and returning to the chat triggers.
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'generation:progress', data: { tokens: 100, elapsedSeconds: 2 }, ts: 1000 },
          { event: 'generation:progress', data: { tokens: 365, elapsedSeconds: 9 }, ts: 2000 },
        ],
      });

      // The freshest counter is restored so the indicator continues instead of resetting.
      expect(useChatStore.getState().generationProgress).toEqual({ tokens: 365, elapsedSeconds: 9 });
    });

    it('realigns the elapsed-clock start to the running turn on active replay', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [{ event: 'generation:progress', data: { tokens: 100, elapsedSeconds: 2 }, ts: 1234 }],
      });

      // streamingStartedAt is realigned to the first buffered event of the running turn (not
      // "now"), so the elapsed seconds continue from the real start instead of restarting at 0.
      expect(useChatStore.getState().streamingStartedAt?.getTime()).toBe(1234);
    });

    it('does not restore progress from a turn that already completed in the buffer', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'generation:progress', data: { tokens: 365, elapsedSeconds: 9 }, ts: 1000 },
          {
            event: 'message:complete',
            data: { id: 'm1', sessionId: 'session-1', type: 'assistant', content: '', timestamp: '2025-01-01T00:00:00.000Z' },
            ts: 2000,
          },
        ],
      });

      // message:complete is a turn boundary — the finished turn's counter is cleared.
      expect(useChatStore.getState().generationProgress).toBeNull();
    });
  });

  describe('provider resolution + CLI-render guard (Story 41.4)', () => {
    it('buffer-replay provider "codex" wins over engineMode "cli" (no CLI rendering on codex)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('codex-session');

      // On a codex stream the payload's engineMode still carries the Claude
      // transmission preference — it must NOT route rendering into CLI paths.
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'codex-session',
        engineMode: 'cli',
        provider: 'codex',
        events: [
          { event: 'message:chunk', data: { sessionId: 'codex-session', messageId: 'm1', content: 'hi', done: false } },
        ],
      });

      expect(useChatStore.getState().currentSessionProvider).toBe('codex');
      expect(useChatStore.getState().streamingEngineMode).not.toBe('cli');
    });

    it('buffer-replay without provider applies engineMode as before (claude regression)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('claude-session');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'claude-session',
        engineMode: 'cli',
        events: [
          { event: 'message:chunk', data: { sessionId: 'claude-session', messageId: 'm1', content: 'hi', done: false } },
        ],
      });

      expect(useChatStore.getState().streamingEngineMode).toBe('cli');
      expect(useChatStore.getState().currentSessionProvider).toBe('claude');
    });

    it('session:created with provider "codex" flips the store provider and skips engineMode', () => {
      renderHook(() => useStreaming());
      // A foreign-minted id belongs to an optimistic first send.
      useChatStore.setState({ isStreaming: true });

      mockSocket.trigger('session:created', {
        sessionId: 'codex-thread',
        model: 'gpt-5.4',
        engineMode: 'cli', // Claude transmission preference riding a codex emit
        provider: 'codex',
      });

      expect(useChatStore.getState().currentSessionProvider).toBe('codex');
      expect(useChatStore.getState().streamingEngineMode).toBeNull();
    });

    it('stream:history with provider "codex" flips the store provider (deep-link refresh path)', () => {
      renderHook(() => useStreaming());

      // must match the viewing session (mismatch guard drops foreign payloads)
      mockSocket.trigger('stream:history', {
        sessionId: 'session-1',
        provider: 'codex',
        messages: [],
      });

      expect(useChatStore.getState().currentSessionProvider).toBe('codex');
    });

    it('stream:history codexServiceTier re-seeds an untouched speed control (BS-31)', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ selectedCodexServiceTier: '' });

      mockSocket.trigger('stream:history', { sessionId: 'session-1', provider: 'codex', messages: [], codexServiceTier: 'priority' });
      expect(useChatStore.getState().selectedCodexServiceTier).toBe('priority');
      // A restore, not a touch — the born-session policy seed must not be skipped
      expect(useChatStore.getState().codexControlTouches).toEqual({});

      // A value the user picked in THIS view wins; a missing key leaves it.
      useChatStore.getState().setSelectedCodexServiceTier('ultrafast');
      mockSocket.trigger('stream:history', { sessionId: 'session-1', provider: 'codex', messages: [], codexServiceTier: 'priority' });
      expect(useChatStore.getState().selectedCodexServiceTier).toBe('ultrafast');
      useChatStore.setState({ selectedCodexServiceTier: '' });
      mockSocket.trigger('stream:history', { sessionId: 'session-1', provider: 'codex', messages: [] });
      expect(useChatStore.getState().selectedCodexServiceTier).toBe('');
    });

    it('stream:history claudeModel/claudeEffort re-seed the selector and pin the session (touched)', () => {
      renderHook(() => useStreaming());
      // Session-switch reset seeded the default chain — a non-empty value must
      // NOT block the restore (only the touched flag does).
      useChatStore.setState({ selectedModel: 'sonnet', modelTouched: false, selectedEffort: 'high', effortTouched: false });

      mockSocket.trigger('stream:history', {
        sessionId: 'session-1',
        messages: [],
        claudeModel: 'claude-opus-4-8',
        claudeEffort: 'max',
      });

      const s = useChatStore.getState();
      expect(s.selectedModel).toBe('claude-opus-4-8');
      expect(s.modelTouched).toBe(true); // pinned: later default re-syncs must not stomp it
      expect(s.selectedEffort).toBe('max');
      expect(s.effortTouched).toBe(true);
    });

    it('stream:history claude re-seed yields to a pick already made in THIS view (touched guard)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().setSelectedModel('claude-fable-5');
      useChatStore.getState().setSelectedEffort('low');

      mockSocket.trigger('stream:history', {
        sessionId: 'session-1',
        messages: [],
        claudeModel: 'claude-opus-4-8',
        claudeEffort: 'max',
      });

      expect(useChatStore.getState().selectedModel).toBe('claude-fable-5');
      expect(useChatStore.getState().selectedEffort).toBe('low');
    });

    it('session:created with a FOREIGN id mid-send rekeys the stream + requests navigation (codex birth)', () => {
      renderHook(() => useStreaming());
      // sender state: isStreaming set by sendMessage; the waiting-UI delay
      // timer seeded streamingSessionId with the stale preallocated UUID
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'session-1' });
      // page session = the preallocated UUID
      // (messageStore.currentSessionId is 'session-1' from the global beforeEach)

      mockSocket.trigger('session:created', {
        sessionId: 'codex-thread-42',
        provider: 'codex',
      });

      const s = useChatStore.getState();
      expect(s.streamingSessionId).toBe('codex-thread-42'); // stream state follows the real id
      expect(s.rekeyedSessionId).toBe('codex-thread-42'); // ChatPage navigates (replace) on this
      expect(s.currentSessionProvider).toBe('codex');
    });

    it('session:created with the SAME id sets no rekey marker (claude preallocated-id regression)', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'session-1', rekeyedSessionId: null });

      mockSocket.trigger('session:created', { sessionId: 'session-1' });

      expect(useChatStore.getState().rekeyedSessionId).toBeNull();
    });

    // RU-03.1 v2 #21: the board / dashboard launcher sends the first message itself
    // and this page joins the live Codex stream on the preallocated UUID afterwards —
    // the join's status/replay (provider:'codex') marks the conversation restored.
    it('a page that joined the live Codex stream on its UUID rekeys to that stream\'s birth', async () => {
      renderHook(() => useStreaming());
      act(() => {
        mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1', provider: 'codex', codexSettings: { model: 'gpt-x', serviceTier: '' } });
        mockSocket.trigger('stream:buffer-replay', { sessionId: 'session-1', events: [], turnOpen: true, provider: 'codex' });
      });
      expect(useChatStore.getState().codexSettingsRestored).toBe(true);

      act(() => {
        mockSocket.trigger('session:created', { sessionId: 'codex-thread-9', provisionalSessionId: 'session-1', provider: 'codex' });
      });

      const s = useChatStore.getState();
      expect(s.rekeyedSessionId).toBe('codex-thread-9');
      expect(s.streamingSessionId).toBe('codex-thread-9');

      // ChatPage replace-navigates to the real id; the turn's answer then lands.
      useMessageStore.setState({ currentSessionId: 'codex-thread-9' });
      mockSocket.trigger('message:chunk', { sessionId: 'codex-thread-9', messageId: 'm-1', content: 'Done', done: false });
      await act(async () => {});
      expect(useChatStore.getState().streamingSegments).toEqual([expect.objectContaining({ type: 'text', content: 'Done' })]);
    });

    it('a birth arriving while the join still shows the restoring sentinel rekeys too', () => {
      renderHook(() => useStreaming());
      act(() => {
        mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1', provider: 'codex' });
      });
      expect(useChatStore.getState().streamingMessageId).toBe('restoring');

      act(() => {
        mockSocket.trigger('session:created', { sessionId: 'codex-thread-9', provisionalSessionId: 'session-1', provider: 'codex' });
      });

      expect(useChatStore.getState()).toMatchObject({ rekeyedSessionId: 'codex-thread-9', streamingSessionId: 'codex-thread-9' });
    });

    it('a page that joined the unborn UUID before the launcher\'s send rekeys to the birth', () => {
      renderHook(() => useStreaming());
      expect(useChatStore.getState().isStreaming).toBe(false);

      act(() => {
        mockSocket.trigger('session:created', { sessionId: 'codex-thread-9', provisionalSessionId: 'session-1', provider: 'codex' });
      });

      expect(useChatStore.getState()).toMatchObject({ isStreaming: true, rekeyedSessionId: 'codex-thread-9', streamingSessionId: 'codex-thread-9' });
    });

    it('a page that sent the first message itself still rekeys with the provisional key named', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'session-1' });

      mockSocket.trigger('session:created', { sessionId: 'codex-thread-9', provisionalSessionId: 'session-1', provider: 'codex' });

      expect(useChatStore.getState()).toMatchObject({ rekeyedSessionId: 'codex-thread-9', streamingSessionId: 'codex-thread-9' });
    });

    it('another conversation\'s late birth (another provisional key) is still dropped', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'session-1', rekeyedSessionId: null });

      mockSocket.trigger('session:created', { sessionId: 'codex-thread-old', provisionalSessionId: 'other-uuid', provider: 'codex' });

      expect(useChatStore.getState()).toMatchObject({ rekeyedSessionId: null, streamingSessionId: 'session-1' });
    });
  });

  describe('stream:buffer-replay tool finalize (reconnect mid-turn)', () => {
    it('snapshot order (provisional → result → canonical) finalizes to ONE completed card (not a stuck duplicate)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'tool:call', data: { id: 'cli-prov-tool-54', name: 'playwright - Page snapshot', input: {}, provisional: true }, ts: 1000 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-54', result: { success: true, output: 'snap' }, provisional: true }, ts: 1100 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-54', name: 'mcp__playwright__browser_snapshot', input: {}, provisional: false }, ts: 1200 },
        ],
      });

      const tools = useChatStore.getState().streamingSegments.filter((s) => s.type === 'tool');
      expect(tools).toHaveLength(1); // finalized in place — NOT two cards
      const t = tools[0];
      expect(t).toMatchObject({ status: 'completed' });
      if (t.type === 'tool') expect(t.toolCall.name).toBe('mcp__playwright__browser_snapshot');
      expect(t).not.toHaveProperty('provisional');
    });

    it('evaluate order (provisional → canonical → result) finalizes to ONE completed card', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'tool:call', data: { id: 'cli-prov-tool-60', name: 'playwright - Evaluate JavaScript', input: {}, provisional: true }, ts: 1000 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-60', name: 'mcp__playwright__browser_evaluate', input: {}, provisional: false }, ts: 1100 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-60', result: { success: true, output: 'res' }, provisional: true }, ts: 1200 },
        ],
      });

      const tools = useChatStore.getState().streamingSegments.filter((s) => s.type === 'tool');
      expect(tools).toHaveLength(1);
      const t = tools[0];
      expect(t).toMatchObject({ status: 'completed' });
      if (t.type === 'tool') expect(t.toolCall.name).toBe('mcp__playwright__browser_evaluate');
      expect(t).not.toHaveProperty('provisional');
    });

    it('tool:result images survive replay (view_image/imagegen preview after re-enter mid-turn)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      const images = [{ url: '/api/projects/p/sessions/s1/images/img-1.png', mimeType: 'image/png', name: 'img-1.png' }];
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'tool:call', data: { id: 'codex-img-1', name: 'view_image', input: { path: 'a.png' } }, ts: 1000 },
          { event: 'tool:result', data: { toolCallId: 'codex-img-1', result: { success: true, output: '', images } }, ts: 1100 },
        ],
      });

      const tools = useChatStore.getState().streamingSegments.filter((s) => s.type === 'tool');
      expect(tools).toHaveLength(1);
      const t = tools[0];
      expect(t).toMatchObject({ status: 'completed' });
      if (t.type === 'tool') expect(t.toolCall.images).toEqual(images);
    });
  });

  describe('stream:buffer-replay standalone permission resolve (re-enter mid-turn)', () => {
    it('an already-answered standalone permission card replays as responded, not a clickable waiting card', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'permission:request', data: { id: 'codex-perm-1', sessionId: 'session-1', toolCall: { id: 'codex-perm-1', name: 'command_execution', input: { command: 'npm test' } }, requiresApproval: true, standalone: true }, ts: 1000 },
          { event: 'permission:resolved', data: { requestId: 'codex-perm-1', approved: true, interactionType: 'permission' }, ts: 1100 },
        ],
      });

      const segments = useChatStore.getState().streamingSegments;
      const card = segments.find((s) => s.type === 'interactive');
      expect(card).toBeDefined();
      expect(card).toMatchObject({ status: 'responded' });
    });

    it('an unanswered standalone permission card still replays as waiting (regression)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'permission:request', data: { id: 'codex-perm-2', sessionId: 'session-1', toolCall: { id: 'codex-perm-2', name: 'command_execution', input: { command: 'npm test' } }, requiresApproval: true, standalone: true }, ts: 1000 },
        ],
      });

      const segments = useChatStore.getState().streamingSegments;
      const card = segments.find((s) => s.type === 'interactive');
      expect(card).toBeDefined();
      expect(card).toMatchObject({ status: 'waiting' });
    });

    // SR-A v2 #14: a card closed by a stop (not answered anywhere) says so on replay.
    it('a question closed by a stop replays as cancelled, not as answered in another browser', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      const askInput = { questions: [{ question: 'Proceed?', header: 'Q', options: [{ label: 'Yes' }, { label: 'No' }], multiSelect: false }] };

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'permission:request', data: { id: 'ask-1', sessionId: 'session-1', toolCall: { id: 'ask-1', name: 'AskUserQuestion', input: askInput }, requiresApproval: true }, ts: 1000 },
          { event: 'permission:resolved', data: { requestId: 'ask-1', approved: false, interactionType: 'question', cancelled: true }, ts: 1100 },
        ],
      });

      const card = useChatStore.getState().streamingSegments.find((s) => s.type === 'interactive');
      expect(card).toMatchObject({ status: 'responded', response: i18n.t('notification:streaming.aborted') });
    });

    // SR-A v2 #6: the stream is still running past an in-stream completion (a background hold
    // expired; the turn waits on its tasks) — the answer and the waiting card are not history yet.
    it('a replay of a turn still waiting on background tasks keeps its answer and waiting card', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        turnOpen: true,
        events: [
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'b1', content: 'THE ANSWER' }, ts: 900 },
          { event: 'background:waiting', data: { sessionId: 'session-1', waiting: true, pendingCount: 1 }, ts: 1000 },
          { event: 'message:complete', data: { id: 'm1', sessionId: 'session-1', type: 'assistant', content: '', timestamp: '2026-11-01T00:00:00.000Z' }, ts: 1100 },
        ],
      });

      const s = useChatStore.getState();
      expect(s.streamingSegments.map((seg) => (seg as { content?: string }).content)).toEqual(['THE ANSWER']);
      expect(s.backgroundWaiting).toBe(true);
    });

    // RU-03.1 v2 #32: the card's clock must count from when the wait began, which only
    // the server knows. A message answered during the wait lowers the card (waiting:false)
    // and its result raises it again; a replay's last frame may be a keep-alive re-emit.
    describe('the waiting card keeps the wait\'s start (RU-03.1 v2 #32)', () => {
      const waitingFrame = (waitingElapsedMs?: number) => ({
        sessionId: 'session-1', waiting: true, pendingCount: 1,
        ...(waitingElapsedMs !== undefined ? { waitingElapsedMs } : {}),
      });

      it('live: a card re-raised after a follow-up continues from the server-measured elapsed time', () => {
        useMessageStore.setState({ currentSessionId: 'session-1' });
        renderHook(() => useStreaming());
        act(() => {
          mockSocket.trigger('background:waiting', waitingFrame(10_000));
          mockSocket.trigger('background:waiting', { sessionId: 'session-1', waiting: false, pendingCount: 0 });
          mockSocket.trigger('background:waiting', waitingFrame(10_200));
        });
        const since = useChatStore.getState().backgroundWaitingSince;
        expect(since).not.toBeNull();
        const shown = Date.now() - since!;
        expect(shown).toBeGreaterThanOrEqual(10_200);
        expect(shown).toBeLessThan(12_000);
      });

      it('live: an older server without the measure keeps the previous behaviour', () => {
        useMessageStore.setState({ currentSessionId: 'session-1' });
        renderHook(() => useStreaming());
        act(() => { mockSocket.trigger('background:waiting', waitingFrame()); });
        const first = useChatStore.getState().backgroundWaitingSince;
        expect(first).not.toBeNull();
        act(() => { mockSocket.trigger('background:waiting', waitingFrame()); });
        expect(useChatStore.getState().backgroundWaitingSince).toBe(first);
        act(() => { mockSocket.trigger('background:waiting', { sessionId: 'session-1', waiting: false, pendingCount: 0 }); });
        expect(useChatStore.getState().backgroundWaitingSince).toBeNull();
      });

      it('replay: a last frame that is a keep-alive re-emit still dates the wait from its first verdict', () => {
        renderHook(() => useStreaming());
        useChatStore.getState().restoreStreaming('session-1');

        mockSocket.trigger('stream:buffer-replay', {
          sessionId: 'session-1',
          turnOpen: true,
          events: [
            { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'b1', content: 'THE ANSWER' }, ts: 900 },
            { event: 'background:waiting', data: waitingFrame(0), ts: 1000 },
            { event: 'background:waiting', data: waitingFrame(10_000), ts: 11_000 },
            { event: 'background:waiting', data: waitingFrame(20_000), ts: 21_000 },
          ],
        });

        const s = useChatStore.getState();
        expect(s.backgroundWaiting).toBe(true);
        expect(s.backgroundWaitingSince).toBe(1000);
        // The stale meter still anchors to the last sign of life, not the wait's start.
        expect(s.backgroundLastActivityTs).toBe(21_000);
      });
    });
  });

  describe('BS-25: parked human-input card survives background traffic across reconnect', () => {
    // A turn held for background work parks an AskUserQuestion / tool approval while the
    // background side keeps emitting (hold state, task notifications, subagent tool cards
    // with OTHER tool-call ids). None of that is evidence the main turn moved past the
    // question, so the rebuilt card must stay answerable — in the replay and live after it.
    const ASK_ID = 'toolu_ask_bs25';
    const askInput = {
      questions: [{ question: 'Which suite next?', header: 'Suite', multiSelect: false, options: [{ label: 'Server' }, { label: 'Client' }] }],
    };
    const ev = (event: string, data: unknown, ts: number) => ({ event, data, ts });
    const askCall = (id: string, ts: number) => ev('tool:call', { id, name: 'AskUserQuestion', input: askInput }, ts);
    const askRequest = (id: string, ts: number) => ev('permission:request', {
      id, sessionId: 'session-1', toolCall: { id, name: 'AskUserQuestion', input: askInput }, requiresApproval: true, standalone: false,
    }, ts);
    // Background-side traffic only: hold state, a task completion, a subagent's tool card.
    const backgroundTraffic = (ts: number) => [
      ev('background:waiting', { sessionId: 'session-1', waiting: true, pendingCount: 1 }, ts),
      ev('system:task-notification', { taskId: 'bg-1', toolUseId: 'toolu_bg_bash', status: 'completed', summary: 'sleep done' }, ts + 1),
      ev('tool:call', { id: 'toolu_sub_read', name: 'Read', input: { file_path: 'a.ts' } }, ts + 2),
      ev('tool:result', { toolCallId: 'toolu_sub_read', result: { success: true, output: 'ok' } }, ts + 3),
      ev('background:waiting', { sessionId: 'session-1', waiting: true, pendingCount: 1 }, ts + 4),
    ];
    const card = (id: string) => useChatStore.getState().streamingSegments.find(
      (s) => s.type === 'interactive' && s.id === id,
    );

    beforeEach(() => {
      useMessageStore.setState({ messages: [], currentSessionId: 'session-1', currentProjectSlug: 'p' });
    });

    it('keeps the replayed question waiting when only background events follow it, in the replay and live (AC5)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          ev('background:waiting', { sessionId: 'session-1', waiting: true, pendingCount: 1 }, 900),
          askCall(ASK_ID, 1000),
          askRequest(ASK_ID, 1001),
          ...backgroundTraffic(1100),
        ],
      });
      expect(card(ASK_ID)).toMatchObject({ status: 'waiting', interactionType: 'question' });

      // The same kinds of events arriving live right after the replay.
      act(() => {
        mockSocket.trigger('background:waiting', { sessionId: 'session-1', waiting: true, pendingCount: 1 });
        mockSocket.trigger('system:task-notification', { taskId: 'bg-2', toolUseId: 'toolu_bg_bash2', status: 'completed', summary: 'second done' });
        mockSocket.trigger('tool:call', { id: 'toolu_sub_grep', name: 'Grep', input: { pattern: 'x' } });
        mockSocket.trigger('tool:result', { toolCallId: 'toolu_sub_grep', result: { success: true, output: '' } });
      });
      expect(card(ASK_ID)).toMatchObject({ status: 'waiting' });
      expect(card(ASK_ID)).not.toHaveProperty('response');
    });

    it('answering the rebuilt question sends permission:respond and the resolution marks it responded (AC6)', async () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.connected = true;

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [askCall(ASK_ID, 1000), askRequest(ASK_ID, 1001), ...backgroundTraffic(1100)],
      });
      expect(card(ASK_ID)).toMatchObject({ status: 'waiting' });

      act(() => {
        useChatStore.getState().respondToInteractive(ASK_ID, { approved: true, value: 'Client' });
      });
      expect(mockSocket.emit).toHaveBeenCalledWith('permission:respond', {
        requestId: ASK_ID, approved: true, interactionType: 'question', response: 'Client',
      });

      act(() => {
        mockSocket.trigger('permission:resolved', { requestId: ASK_ID, approved: true, interactionType: 'question', response: 'Client' });
      });
      expect(card(ASK_ID)).toMatchObject({ status: 'responded', response: 'Client' });

      // The turn resumes: main-turn text after the answer renders normally.
      act(() => {
        mockSocket.trigger('message:chunk', { sessionId: 'session-1', messageId: 'msg-after', content: 'Running the client suite.', done: false });
      });
      await act(async () => { await Promise.resolve(); });
      expect(useChatStore.getState().streamingSegments.some(
        (s) => s.type === 'text' && s.content.includes('Running the client suite.'),
      )).toBe(true);
      expect(card(ASK_ID)).toMatchObject({ status: 'responded', response: 'Client' });
    });

    it('a parked tool approval rebuilt from the replay stays waiting through background traffic and settles on answer (AC4, AC6)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.connected = true;

      const editInput = { file_path: 'a.ts', old_string: 'a', new_string: 'b' };
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          ev('tool:call', { id: 'toolu_edit', name: 'Edit', input: editInput }, 1000),
          ev('permission:request', {
            id: 'toolu_edit', sessionId: 'session-1', toolCall: { id: 'toolu_edit', name: 'Edit', input: editInput }, requiresApproval: true, standalone: false,
          }, 1001),
          ...backgroundTraffic(1100),
        ],
      });
      const editCard = () => useChatStore.getState().streamingSegments.find(
        (s) => s.type === 'tool' && s.toolCall.id === 'toolu_edit',
      );
      expect(editCard()).toMatchObject({ permissionId: 'toolu_edit', permissionStatus: 'waiting' });

      act(() => {
        mockSocket.trigger('background:waiting', { sessionId: 'session-1', waiting: true, pendingCount: 1 });
        mockSocket.trigger('tool:call', { id: 'toolu_sub_glob', name: 'Glob', input: { pattern: '*' } });
      });
      expect(editCard()).toMatchObject({ permissionStatus: 'waiting' });

      act(() => {
        useChatStore.getState().respondToolPermission('toolu_edit', true);
      });
      expect(mockSocket.emit).toHaveBeenCalledWith('permission:respond', {
        requestId: 'toolu_edit', approved: true, interactionType: 'permission',
      });
      act(() => {
        mockSocket.trigger('permission:resolved', { requestId: 'toolu_edit', approved: true, interactionType: 'permission' });
      });
      expect(editCard()).toMatchObject({ permissionStatus: 'approved' });
    });

    it('still retires the waiting card when main-turn text follows it live (current contract)', async () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [askCall(ASK_ID, 1000), askRequest(ASK_ID, 1001), ...backgroundTraffic(1100)],
      });
      expect(card(ASK_ID)).toMatchObject({ status: 'waiting' });

      act(() => {
        mockSocket.trigger('message:chunk', { sessionId: 'session-1', messageId: 'msg-main', content: 'Moving on.', done: false });
      });
      await act(async () => { await Promise.resolve(); });
      expect(card(ASK_ID)).toMatchObject({ status: 'responded' });
    });

    it('an already-answered question (matching tool:result in the replay) is not revived, even with background events mixed in (AC7)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          askCall('toolu_ask_done', 1000),
          askRequest('toolu_ask_done', 1001),
          ...backgroundTraffic(1100),
          ev('tool:result', { toolCallId: 'toolu_ask_done', result: { success: true, output: 'User answered' } }, 1200),
          ev('system:task-notification', { taskId: 'bg-3', toolUseId: 'toolu_bg_bash3', status: 'completed', summary: 'late' }, 1201),
        ],
      });

      expect(card('toolu_ask_done')).toMatchObject({ status: 'responded' });
    });
  });

  describe('Codex runtime effort echo survives token updates', () => {
    const usage = {
      inputTokens: 1000, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
      totalCostUSD: 0, contextWindow: 272000, model: 'gpt-current', codexEffort: 'low',
    };
    const exactUsage = { inputTokens: 1050, outputTokens: 50, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };
    const estimate = { estimatedTokens: 1100, contextWindow: 272000 };

    it.each(['stream:history', 'session:resumed', 'stream:status', 'stream:buffer-replay'])('restores runtime echo from %s without replacing user clears or losing the later token seed', (event) => {
      renderHook(() => useStreaming());
      useChatStore.setState({ contextUsage: null });
      useChatStore.getState().setSelectedCodexModel('');
      useChatStore.getState().setSelectedCodexEffort('');
      act(() => {
        mockSocket.trigger(event, {
          sessionId: 'session-1', provider: 'codex', messages: [], active: false, events: [],
          codexSettings: { model: 'gpt-current', effort: 'low', serviceTier: '', approvalPolicy: 'never', sandboxPolicy: 'workspace-write' },
        });
      });
      expect(useChatStore.getState().contextUsage).toMatchObject({ model: 'gpt-current', codexEffort: 'low' });

      const { model: _model, codexEffort: _effort, ...tokenSeed } = usage;
      act(() => mockSocket.trigger('context:usage', tokenSeed));

      expect(useChatStore.getState().contextUsage).toMatchObject(usage);
      expect(useChatStore.getState()).toMatchObject({ selectedCodexModel: '', selectedCodexEffort: '' });
    });

    it.each(['context:estimate', 'assistant:usage'])('preserves the effective model and effort after live %s when the override was cleared', (event) => {
      renderHook(() => useStreaming());
      useChatStore.setState({ contextUsage: usage });
      useChatStore.getState().setSelectedCodexEffort('');

      act(() => mockSocket.trigger(event, event === 'context:estimate' ? estimate : exactUsage));

      expect(useChatStore.getState().contextUsage).toMatchObject({ model: 'gpt-current', codexEffort: 'low' });
      expect(useChatStore.getState().selectedCodexEffort).toBe('');
    });

    it('preserves the latest usage echo through replayed estimates and exact usage reports', () => {
      renderHook(() => useStreaming());
      act(() => {
        mockSocket.trigger('stream:status', { sessionId: 'session-1', provider: 'codex', active: true });
        mockSocket.trigger('stream:buffer-replay', {
          sessionId: 'session-1', provider: 'codex', events: [
            { event: 'context:usage', data: usage },
            { event: 'context:estimate', data: estimate },
            { event: 'assistant:usage', data: exactUsage },
          ],
        });
      });

      expect(useChatStore.getState().contextUsage).toMatchObject({ ...exactUsage, model: 'gpt-current', codexEffort: 'low' });
    });

    it('uses the session snapshot echo when the replay contains only token updates', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ contextUsage: usage });
      useChatStore.getState().setSelectedCodexEffort('');
      act(() => {
        mockSocket.trigger('stream:status', { sessionId: 'session-1', provider: 'codex', active: true });
        mockSocket.trigger('stream:buffer-replay', {
          sessionId: 'session-1', provider: 'codex',
          codexSettings: { model: 'gpt-latest', effort: 'high', serviceTier: '', approvalPolicy: 'never', sandboxPolicy: 'workspace-write' },
          events: [{ event: 'context:estimate', data: estimate }, { event: 'assistant:usage', data: exactUsage }],
        });
      });

      expect(useChatStore.getState().contextUsage).toMatchObject({ model: 'gpt-latest', codexEffort: 'high' });
      expect(useChatStore.getState().selectedCodexEffort).toBe('');
    });
  });

  describe('Codex session settings restore', () => {
    const codexSettings = {
      model: 'gpt-session-model', effort: 'high', serviceTier: 'priority',
      approvalPolicy: 'never', sandboxPolicy: 'danger-full-access',
      selected: { model: 'gpt-session-model', effort: 'high' },
    };

    it.each(['stream:history', 'session:resumed', 'stream:status', 'stream:buffer-replay'])('restores the session snapshot from %s instead of non-empty defaults', (event) => {
      renderHook(() => useStreaming());
      useChatStore.setState({ selectedCodexModel: 'gpt-default', selectedCodexEffort: 'low', selectedCodexServiceTier: 'other-tier' });

      act(() => {
        mockSocket.trigger(event, {
          sessionId: 'session-1', provider: 'codex', codexSettings, messages: [], active: false, events: [],
        });
      });

      expect(useChatStore.getState()).toMatchObject({
        selectedCodexModel: codexSettings.model, selectedCodexEffort: 'high', selectedCodexServiceTier: 'priority',
        codexApprovalPolicy: 'never', codexSandboxPolicy: 'danger-full-access', codexControlTouches: {},
      });
    });

    // RU-08 v2 #48: an axis the last turn was sent at Default reopens at Default — the
    // value the engine ran feeds the display echo only, never the selection.
    it.each(['stream:history', 'session:created', 'session:resumed', 'stream:status', 'stream:buffer-replay'])('keeps an axis sent at Default at Default on %s, showing what ran only as the echo', (event) => {
      renderHook(() => useStreaming());
      useChatStore.setState({ selectedCodexModel: 'gpt-default', selectedCodexEffort: 'low' });

      act(() => {
        mockSocket.trigger(event, {
          sessionId: 'session-1', provider: 'codex', messages: [], active: false, events: [],
          codexSettings: { ...codexSettings, model: 'gpt-config-model', effort: 'xhigh', selected: {} },
        });
      });

      expect(useChatStore.getState()).toMatchObject({ selectedCodexModel: '', selectedCodexEffort: '', codexControlTouches: {} });
      expect(useChatStore.getState().contextUsage).toMatchObject({ model: 'gpt-config-model', codexEffort: 'xhigh' });
    });

    it("a person's pick on this screen still outranks the echo of a Default turn", () => {
      renderHook(() => useStreaming());
      useChatStore.getState().setSelectedCodexModel('gpt-picked');
      act(() => {
        mockSocket.trigger('session:resumed', { sessionId: 'session-1', provider: 'codex', codexSettings: { ...codexSettings, selected: {} } });
      });
      expect(useChatStore.getState().selectedCodexModel).toBe('gpt-picked');
    });

    it('does not restore settings from another session', () => {
      renderHook(() => useStreaming());
      act(() => {
        mockSocket.trigger('stream:status', { sessionId: 'other-session', active: false, codexSettings });
        mockSocket.trigger('session:resumed', { sessionId: 'other-session', provider: 'codex', codexSettings });
        mockSocket.trigger('stream:buffer-replay', { sessionId: 'other-session', provider: 'codex', codexSettings, events: [] });
      });
      expect(useChatStore.getState()).toMatchObject({ selectedCodexModel: '', selectedCodexServiceTier: '' });
    });

    it('rejects a late foreign init while the viewed Codex session is already running', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreCodexSessionSettings({ serviceTier: '', model: 'gpt-current' });
      useChatStore.getState().startStreaming('session-1', 'current-msg');
      act(() => {
        mockSocket.trigger('session:resumed', { sessionId: 'old-session', provider: 'codex', codexSettings });
      });
      expect(useChatStore.getState()).toMatchObject({ streamingSessionId: 'session-1', selectedCodexModel: 'gpt-current', rekeyedSessionId: null });
    });

    it('restores an explicit default tier after a Fast snapshot', () => {
      renderHook(() => useStreaming());
      act(() => {
        mockSocket.trigger('session:resumed', { sessionId: 'session-1', provider: 'codex', codexSettings });
        mockSocket.trigger('stream:status', { sessionId: 'session-1', active: true, codexSettings: { ...codexSettings, serviceTier: '' } });
      });
      expect(useChatStore.getState().selectedCodexServiceTier).toBe('');
    });

    it('preserves an explicit default selection when a legacy history arrives later', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().setSelectedCodexModel('');
      useChatStore.getState().setSelectedCodexEffort('');
      useChatStore.getState().setSelectedCodexServiceTier('');

      act(() => {
        mockSocket.trigger('stream:history', {
          sessionId: 'session-1', provider: 'codex', messages: [],
          codexModel: 'gpt-old-model', codexEffort: 'high', codexServiceTier: 'priority',
        });
      });
      expect(useChatStore.getState()).toMatchObject({ selectedCodexModel: '', selectedCodexEffort: '', selectedCodexServiceTier: '' });
    });
  });

  describe('Codex async questions stay open while generation continues', () => {
    const questionId = 'codex-async-question-1';
    const request = {
      id: questionId,
      sessionId: 'session-1',
      toolCall: {
        id: questionId,
        name: 'AskUserQuestion',
        input: {
          codexAsync: true,
          questions: [{ question: 'Which suite next?', header: '', options: [{ label: 'Server' }, { label: 'Client' }] }],
        },
      },
      requiresApproval: true,
    };
    const chunk = { sessionId: 'session-1', messageId: 'msg-after-question', content: 'Continuing the investigation.', done: false };
    const result = { toolCallId: questionId, result: { success: true, output: 'Question queued' } };
    const card = () => useChatStore.getState().streamingSegments.find(
      (s) => s.type === 'interactive' && s.id === questionId,
    );

    beforeEach(() => {
      useChatStore.setState({ currentSessionProvider: 'codex' });
    });

    it('keeps an unanswered async question waiting when live text continues', async () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      act(() => {
        mockSocket.trigger('permission:request', request);
        mockSocket.trigger('message:chunk', chunk);
      });
      await act(async () => {});

      expect(card()).toMatchObject({ status: 'waiting' });
      expect(card()).not.toHaveProperty('response');
      expect(useChatStore.getState().streamingSegments).toContainEqual(expect.objectContaining({
        type: 'text', content: chunk.content,
      }));
    });

    it.each(['live', 'replay'] as const)('keeps an async question waiting after its queued tool result (%s)', (delivery) => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      act(() => {
        if (delivery === 'live') {
          mockSocket.trigger('permission:request', request);
          mockSocket.trigger('tool:result', result);
        } else {
          mockSocket.trigger('stream:buffer-replay', {
            sessionId: 'session-1',
            events: [
              { event: 'permission:request', data: request, ts: 1000 },
              { event: 'tool:result', data: result, ts: 1100 },
              { event: 'message:chunk', data: chunk, ts: 1200 },
            ],
          });
        }
      });

      expect(card()).toMatchObject({ status: 'waiting' });
      expect(card()).not.toHaveProperty('response');
    });

    it('preserves a replayed question through live output and resolves it only on the answer event', async () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      act(() => {
        mockSocket.trigger('stream:buffer-replay', {
          sessionId: 'session-1',
          events: [
            { event: 'permission:request', data: request, ts: 1000 },
            { event: 'message:chunk', data: chunk, ts: 1100 },
          ],
        });
      });
      expect(card()).toMatchObject({ status: 'waiting' });

      act(() => {
        mockSocket.trigger('message:chunk', { ...chunk, messageId: 'msg-live', content: 'More progress.' });
      });
      await act(async () => {});
      expect(card()).toMatchObject({ status: 'waiting' });

      act(() => {
        mockSocket.trigger('permission:resolved', {
          requestId: questionId, approved: true, interactionType: 'question', response: 'Client',
        });
        mockSocket.trigger('message:chunk', { ...chunk, messageId: 'msg-answer', content: 'Running the client suite.' });
      });
      await act(async () => {});
      expect(card()).toMatchObject({ status: 'responded', response: 'Client' });
    });
  });

  describe('stream:buffer-replay text/thinking finalize (reconnect mid-turn)', () => {
    it('text: canonical chunk replaces the provisional preview → ONE text segment (no duplicate)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'cli-prov-text-1', content: 'Hello world', provisional: true }, ts: 1000 },
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'cli-fin-text-1', content: 'Hello world', provisional: false }, ts: 1100 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-0', name: 'Read', input: {}, provisional: true }, ts: 1200 },
        ],
      });
      const texts = useChatStore.getState().streamingSegments.filter((s) => s.type === 'text');
      expect(texts).toHaveLength(1);
      if (texts[0].type === 'text') expect(texts[0].content).toBe('Hello world');
      expect(texts[0]).not.toHaveProperty('provisional');
    });

    it('thinking: canonical chunk replaces the provisional ∴ preview → ONE thinking segment', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'thinking:chunk', data: { content: 'pondering the plan', provisional: true }, ts: 1000 },
          { event: 'thinking:chunk', data: { content: 'pondering the plan', provisional: false }, ts: 1100 },
        ],
      });
      const thinks = useChatStore.getState().streamingSegments.filter((s) => s.type === 'thinking');
      expect(thinks).toHaveLength(1);
      if (thinks[0].type === 'thinking') expect(thinks[0].content).toBe('pondering the plan');
      expect(thinks[0]).not.toHaveProperty('provisional');
    });

    // Real mobile sleep/wake order (captured from a live turn): TWO provisional blocks (screen scrape)
    // buffer up BEFORE their canonicals (file) arrive, so canonical/provisional INTERLEAVE across blocks.
    // Each canonical must finalize its OWN block — i.e. the OLDEST still-provisional segment — not the
    // last one. A "last segment" match binds block A's canonical to block B's provisional and leaves both
    // copies of each block alive ("정본+잠정 둘 다" — the whole turn renders twice on wake).
    it('interleaved provisional blocks then canonicals: each canonical replaces its OLDEST provisional, no duplicates', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'thinking:chunk', data: { content: 'plan A prov', provisional: true }, ts: 1000 },
          { event: 'message:chunk', data: { content: 'answer A prov', provisional: true }, ts: 1010 },
          { event: 'thinking:chunk', data: { content: 'plan B prov', provisional: true }, ts: 1020 },
          { event: 'message:chunk', data: { content: 'answer B prov', provisional: true }, ts: 1030 },
          { event: 'thinking:chunk', data: { content: 'plan A canonical', provisional: false }, ts: 1040 },
          { event: 'message:chunk', data: { content: 'answer A canonical', provisional: false }, ts: 1050 },
          { event: 'thinking:chunk', data: { content: 'plan B canonical', provisional: false }, ts: 1060 },
          { event: 'message:chunk', data: { content: 'answer B canonical', provisional: false }, ts: 1070 },
          // trailing tool:call flushes the final pending canonical text (mirrors a real turn continuing)
          { event: 'tool:call', data: { id: 'cli-flush', name: 'Read', input: {}, provisional: false }, ts: 1080 },
        ],
      });
      const segs = useChatStore.getState().streamingSegments;
      expect(segs.filter((s) => (s as { provisional?: boolean }).provisional)).toHaveLength(0); // all finalized, no badges
      const thinks = segs.filter((s) => s.type === 'thinking');
      const texts = segs.filter((s) => s.type === 'text');
      expect(thinks.map((s) => (s.type === 'thinking' ? s.content : ''))).toEqual(['plan A canonical', 'plan B canonical']);
      expect(texts.map((s) => (s.type === 'text' ? s.content : ''))).toEqual(['answer A canonical', 'answer B canonical']);
    });

    // SDK replay parity with the live path: chunks of one text block share a block-stable
    // messageId. A tool card interleaved mid-block (routine while a background subagent streams
    // its activity) must not split the text on replay, and the segment keeps the id so
    // post-replay LIVE deltas of the same block re-attach seamlessly.
    it('SDK: same-id chunks interleaved by tool cards re-attach to ONE text segment on replay', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        engineMode: 'sdk',
        events: [
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'msg-5', content: '63개 진실 파일' }, ts: 1000 },
          { event: 'tool:call', data: { id: 'toolu_bg_read1', name: 'Read', input: { file_path: 't038.md' } }, ts: 1010 },
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'msg-5', content: ' + tree.md가 glob에 매칭' }, ts: 1020 },
          { event: 'tool:call', data: { id: 'toolu_bg_read2', name: 'Read', input: { file_path: 't039.md' } }, ts: 1030 },
        ],
      });
      const segs = useChatStore.getState().streamingSegments;
      const texts = segs.filter((s) => s.type === 'text');
      expect(texts).toHaveLength(1); // NOT split by the interleaved tool cards
      if (texts[0].type === 'text') {
        expect(texts[0].content).toBe('63개 진실 파일 + tree.md가 glob에 매칭');
        expect((texts[0] as { messageId?: string }).messageId).toBe('msg-5');
      }
      expect(segs.filter((s) => s.type === 'tool')).toHaveLength(2);
    });

    it('SDK: chunks with DIFFERENT block ids stay separate segments on replay', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        engineMode: 'sdk',
        events: [
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'msg-5', content: 'first block' }, ts: 1000 },
          { event: 'tool:call', data: { id: 'toolu_x', name: 'Read', input: {} }, ts: 1010 },
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'msg-6', content: 'second block' }, ts: 1020 },
        ],
      });
      const texts = useChatStore.getState().streamingSegments.filter((s) => s.type === 'text');
      expect(texts.map((s) => (s.type === 'text' ? s.content : ''))).toEqual(['first block', 'second block']);
    });

    // Rejoin timestamp fidelity: a replayed text segment's createdAt must be its block's FIRST
    // chunk server ts (each buffered entry carries `ts`), not the replay-processing time.
    // Stamping "now" is what reset the bubble's relative clock to "방금 전" on every re-entry.
    it('replayed text segments keep the block\'s first-chunk server ts as createdAt (no reset to replay time)', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      const tsA = Date.now() - 10 * 60 * 1000; // block A's real first output: 10 minutes ago
      const tsB = tsA + 60_000;
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        engineMode: 'sdk',
        events: [
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'msg-1', content: 'first ' }, ts: tsA },
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'msg-1', content: 'block' }, ts: tsA + 5000 },
          { event: 'tool:call', data: { id: 'toolu_x', name: 'Read', input: {} }, ts: tsA + 10_000 },
          { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'msg-2', content: 'second block' }, ts: tsB },
        ],
      });
      const texts = useChatStore.getState().streamingSegments.filter((s) => s.type === 'text');
      expect(texts.map((s) => (s as { createdAt?: string }).createdAt)).toEqual([
        new Date(tsA).toISOString(),
        new Date(tsB).toISOString(),
      ]);
    });

    it('SDK: same-id THINKING chunks interleaved by a tool card re-attach to ONE thinking segment on replay', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        engineMode: 'sdk',
        events: [
          { event: 'thinking:chunk', data: { content: 'pondering the plan', messageId: 'msg-7' }, ts: 1000 },
          { event: 'tool:call', data: { id: 'toolu_bg', name: 'Read', input: { file_path: 't038.md' } }, ts: 1010 },
          { event: 'thinking:chunk', data: { content: ' and its edge cases', messageId: 'msg-7' }, ts: 1020 },
        ],
      });
      const segs = useChatStore.getState().streamingSegments;
      const thinks = segs.filter((s) => s.type === 'thinking');
      expect(thinks).toHaveLength(1); // NOT split by the interleaved tool card
      if (thinks[0].type === 'thinking') {
        expect(thinks[0].content).toBe('pondering the plan and its edge cases');
        expect((thinks[0] as { messageId?: string }).messageId).toBe('msg-7');
      }
      expect(segs.filter((s) => s.type === 'tool')).toHaveLength(1);
    });
  });

  // Real harness capture (_harness_cli.ts, opus-4-8): 6 interleaved Read/Search tools in ONE live
  // turn. The buffer mixes BOTH completion orders the server actually emits — pattern A
  // (prov USE → prov RESULT → CANON USE) for tools 0/2/3/4/5 and pattern B
  // (prov USE → CANON USE → prov RESULT) for tool 1 — plus the N:M friendly-name case
  // (screen 'Search' → file 'Glob', same synthId). A reconnect mid-turn replays this whole buffer;
  // every tool must finalize to a SINGLE completed card. A stuck 'pending' here = the "Read 초록인데
  // 카드 spinner" reconnect symptom.
  describe('stream:buffer-replay multi-tool live reconnect (real harness sequence)', () => {
    it('6 interleaved Read/Search tools (mixed completion orders) all finalize to ONE completed card each', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          // tool-0: pattern A (prov USE → prov RESULT → CANON USE)
          { event: 'tool:call', data: { id: 'cli-prov-tool-0', name: 'Read', input: {}, provisional: true }, ts: 1000 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-0', result: { success: true, output: '' }, provisional: true }, ts: 1010 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-0', name: 'Read', input: { file_path: 'package.json' }, provisional: false }, ts: 1020 },
          // tool-1: pattern B (prov USE → CANON USE → prov RESULT)
          { event: 'tool:call', data: { id: 'cli-prov-tool-1', name: 'Read', input: {}, provisional: true }, ts: 1030 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-1', name: 'Read', input: { file_path: 'tsconfig.json' }, provisional: false }, ts: 1040 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-1', result: { success: true, output: '' }, provisional: true }, ts: 1050 },
          // tool-2: pattern A + N:M friendly name (screen 'Search' → file 'Glob')
          { event: 'tool:call', data: { id: 'cli-prov-tool-2', name: 'Search', input: {}, provisional: true }, ts: 1060 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-2', result: { success: true, output: '' }, provisional: true }, ts: 1070 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-2', name: 'Glob', input: { pattern: '**/*' }, provisional: false }, ts: 1080 },
          // tool-3/4/5: pattern A
          { event: 'tool:call', data: { id: 'cli-prov-tool-3', name: 'Read', input: {}, provisional: true }, ts: 1090 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-3', result: { success: true, output: '' }, provisional: true }, ts: 1100 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-3', name: 'Read', input: { file_path: 'packages/client/package.json' }, provisional: false }, ts: 1110 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-4', name: 'Read', input: {}, provisional: true }, ts: 1120 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-4', result: { success: true, output: '' }, provisional: true }, ts: 1130 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-4', name: 'Read', input: { file_path: 'packages/server/package.json' }, provisional: false }, ts: 1140 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-5', name: 'Read', input: {}, provisional: true }, ts: 1150 },
          { event: 'tool:result', data: { toolCallId: 'cli-prov-tool-5', result: { success: true, output: '' }, provisional: true }, ts: 1160 },
          { event: 'tool:call', data: { id: 'cli-prov-tool-5', name: 'Read', input: { file_path: 'README.md' }, provisional: false }, ts: 1170 },
        ],
      });

      const tools = useChatStore.getState().streamingSegments.filter((s) => s.type === 'tool');
      expect(tools).toHaveLength(6); // one card per tool — no stuck duplicates
      for (const t of tools) {
        expect(t).toMatchObject({ status: 'completed' }); // none stuck on the pending spinner
        expect(t).not.toHaveProperty('provisional'); // badge dropped
      }
      // The friendly screen name was overwritten by the canonical file name.
      const names = tools.map((t) => (t.type === 'tool' ? t.toolCall.name : '')).sort();
      expect(names).toEqual(['Glob', 'Read', 'Read', 'Read', 'Read', 'Read']);
    });
  });

  // The LIVE path (real-time tool:call / tool:result events, NOT buffer-replay). This is what a user
  // sees during a normal turn with no menu-switch / sleep. Same real harness sequence: pattern A
  // (prov USE → prov RESULT → CANON USE), pattern B (prov USE → CANON USE → prov RESULT), and the
  // N:M friendly name (Search → Glob). Every tool must end 'completed' — a stuck 'pending' here is the
  // live "Read 초록인데 카드 spinner" the user reports.
  describe('LIVE tool reconcile — real-time events (not buffer-replay)', () => {
    it('6 tools (mixed completion orders + Search→Glob) all reach completed via live tool:call/tool:result', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1'); // isStreaming = true (live turn)

      const live = (event: string, data: unknown) => mockSocket.trigger(event, data);

      // tool-0: pattern A
      live('tool:call', { id: 'cli-prov-tool-0', name: 'Read', input: {}, provisional: true });
      live('tool:result', { toolCallId: 'cli-prov-tool-0', result: { success: true, output: '' }, provisional: true });
      live('tool:call', { id: 'cli-prov-tool-0', name: 'Read', input: { file_path: 'package.json' }, provisional: false });
      // tool-1: pattern B
      live('tool:call', { id: 'cli-prov-tool-1', name: 'Read', input: {}, provisional: true });
      live('tool:call', { id: 'cli-prov-tool-1', name: 'Read', input: { file_path: 'tsconfig.json' }, provisional: false });
      live('tool:result', { toolCallId: 'cli-prov-tool-1', result: { success: true, output: '' }, provisional: true });
      // tool-2: pattern A + N:M (Search → Glob)
      live('tool:call', { id: 'cli-prov-tool-2', name: 'Search', input: {}, provisional: true });
      live('tool:result', { toolCallId: 'cli-prov-tool-2', result: { success: true, output: '' }, provisional: true });
      live('tool:call', { id: 'cli-prov-tool-2', name: 'Glob', input: { pattern: '**/*' }, provisional: false });
      // tool-3/4/5: pattern A
      for (const [slot, file] of [['3', 'a.ts'], ['4', 'b.ts'], ['5', 'c.ts']] as const) {
        live('tool:call', { id: `cli-prov-tool-${slot}`, name: 'Read', input: {}, provisional: true });
        live('tool:result', { toolCallId: `cli-prov-tool-${slot}`, result: { success: true, output: '' }, provisional: true });
        live('tool:call', { id: `cli-prov-tool-${slot}`, name: 'Read', input: { file_path: file }, provisional: false });
      }

      const tools = useChatStore.getState().streamingSegments.filter((s) => s.type === 'tool');
      expect(tools).toHaveLength(6);
      for (const t of tools) {
        expect(t).toMatchObject({ status: 'completed' });
        expect(t).not.toHaveProperty('provisional');
      }
    });
  });

  describe('cli:phase event (Story 36.2 — transient CLI boot/inject phase)', () => {
    it('stores the phase on a live cli:phase event', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('cli:phase', { phase: 'launching' });

      expect(useChatStore.getState().cliPhase).toBe('launching');
    });

    it('clears the phase on a null cli:phase event (hand-off to generation:progress)', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('cli:phase', { phase: 'waiting' });
      expect(useChatStore.getState().cliPhase).toBe('waiting');

      mockSocket.trigger('cli:phase', { phase: null });
      expect(useChatStore.getState().cliPhase).toBeNull();
    });

    it('registers and cleans up the cli:phase listener', () => {
      const { unmount } = renderHook(() => useStreaming());

      expect(mockSocket.on).toHaveBeenCalledWith('cli:phase', expect.any(Function));

      unmount();

      expect(mockSocket.off).toHaveBeenCalledWith('cli:phase', expect.any(Function));
    });

    it('does not restore cli:phase when replaying an INACTIVE stream', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [{ event: 'cli:phase', data: { phase: 'launching' } }],
      });

      expect(useChatStore.getState().cliPhase).toBeNull();
    });

    it('restores the LAST cli:phase when re-entering an active stream mid-turn', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'cli:phase', data: { phase: 'launching' }, ts: 1000 },
          { event: 'cli:phase', data: { phase: 'waiting' }, ts: 2000 },
        ],
      });

      expect(useChatStore.getState().cliPhase).toBe('waiting');
    });
  });

  describe('cleanup', () => {
    it('removes event listeners on unmount', () => {
      const { unmount } = renderHook(() => useStreaming());

      // Verify listeners were registered
      expect(mockSocket.on).toHaveBeenCalledWith('message:chunk', expect.any(Function));
      expect(mockSocket.on).toHaveBeenCalledWith('message:complete', expect.any(Function));

      unmount();

      // Verify listeners were removed
      expect(mockSocket.off).toHaveBeenCalledWith('message:chunk', expect.any(Function));
      expect(mockSocket.off).toHaveBeenCalledWith('message:complete', expect.any(Function));
    });
  });

  describe('handleUserMessage — reconnection buffer replay (Story 18.3)', () => {
    it('TC-R1: adds user message from buffer replay via addUserMessage', () => {
      useMessageStore.setState({
        messages: [
          { id: 'msg-1', type: 'user', content: 'hello world', timestamp: new Date().toISOString() },
        ] as ReturnType<typeof useMessageStore.getState>['messages'],
        currentProjectSlug: 'test-project',
        currentSessionId: 'test-session',
      });

      renderHook(() => useStreaming());

      // Buffer replay sends content — addUserMessage always adds (server-authoritative)
      mockSocket.trigger('user:message', { content: 'hello world  ', sessionId: 'test-session' });

      // Message is added (trimmed) since addUserMessage doesn't deduplicate
      expect(useMessageStore.getState().messages).toHaveLength(2);
      expect(useMessageStore.getState().messages[1].content).toBe('hello world');
    });

    it('TC-R2: adds optimistic message when content does not match last user message', () => {
      useMessageStore.setState({
        messages: [
          { id: 'msg-1', type: 'user', content: 'first message', timestamp: new Date().toISOString() },
        ] as ReturnType<typeof useMessageStore.getState>['messages'],
        currentProjectSlug: 'test-project',
        currentSessionId: 'test-session',
      });

      renderHook(() => useStreaming());

      mockSocket.trigger('user:message', { content: 'different message', sessionId: 'test-session' });

      // Should add new message
      expect(useMessageStore.getState().messages).toHaveLength(2);
    });

    it('TC-R10: multiple buffer replay calls preserve message order', () => {
      useMessageStore.setState({
        messages: [
          { id: 'msg-1', type: 'user', content: 'first', timestamp: new Date().toISOString() },
          { id: 'msg-2', type: 'assistant', content: 'response 1', timestamp: new Date().toISOString() },
        ] as ReturnType<typeof useMessageStore.getState>['messages'],
        currentProjectSlug: 'test-project',
        currentSessionId: 'test-session',
      });

      renderHook(() => useStreaming());

      // Buffer replays a new user message (not matching last user msg)
      mockSocket.trigger('user:message', { content: 'second', sessionId: 'test-session' });

      const msgs = useMessageStore.getState().messages;
      expect(msgs).toHaveLength(3);
      // Original messages remain in order, new message appended at end
      expect(msgs[0].content).toBe('first');
      expect(msgs[1].content).toBe('response 1');
      expect(msgs[2].content).toBe('second');
    });

    it('shows a message of attachments with no text — live and on buffer replay (RU-03.3 v2 #27)', () => {
      useMessageStore.setState({
        messages: [] as ReturnType<typeof useMessageStore.getState>['messages'],
        currentProjectSlug: 'test-project',
        currentSessionId: 'test-session',
      });
      const images = [{ url: '/api/img/a.png', mimeType: 'image/png', name: 'a.png' }];

      renderHook(() => useStreaming());

      mockSocket.trigger('user:message', { content: '', sessionId: 'test-session', images });
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'test-session',
        events: [{ event: 'user:message', data: { content: '', sessionId: 'test-session', images, timestamp: '2026-11-06T00:00:00.000Z' } }],
      });

      const users = useMessageStore.getState().messages.filter((m) => m.type === 'user');
      expect(users).toHaveLength(2);
      expect(users.every((m) => m.content === '' && m.images?.[0]?.name === 'a.png')).toBe(true);
    });

    it('still ignores a user message with neither text nor attachments', () => {
      useMessageStore.setState({
        messages: [] as ReturnType<typeof useMessageStore.getState>['messages'],
        currentProjectSlug: 'test-project',
        currentSessionId: 'test-session',
      });

      renderHook(() => useStreaming());

      mockSocket.trigger('user:message', { content: '', sessionId: 'test-session' });
      expect(useMessageStore.getState().messages).toHaveLength(0);
    });
  });

  describe('handleStreamStatus — inactive handling (Story 18.3)', () => {
    it('TC-R3: calls completeStreaming when stream:status active=false and isStreaming=true', () => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'partial' }],
        streamingStartedAt: new Date(),
      });
      useMessageStore.setState({
        messages: [],
        currentProjectSlug: 'test-project',
        currentSessionId: 'session-1',
      });

      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1' });

      // completeStreaming: converts segments to messages, sets isStreaming: false
      expect(useChatStore.getState().isStreaming).toBe(false);

    });

    it('TC-R5: does nothing when stream:status active=false and isStreaming=false', () => {
      useChatStore.setState({
        isStreaming: false,
        streamingSessionId: null,
        streamingSegments: [],
      });

      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1' });

      // No state change
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    // RU-03.2.1 v2 verify4 #18: the join answer's mode decides the conversation —
    // a late project-settings arrival may re-resolve only an undecided mode.
    it.each([
      ['remembered (ledger restore)', false],
      ['live engine', true],
    ])('a %s mode from stream:status pins the conversation\'s mode', (_label, active) => {
      useChatStore.setState({ isStreaming: false, permissionMode: 'auto', permissionTouched: false });
      useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1' });
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active, sessionId: 'session-1', permissionMode: 'plan' });

      expect(useChatStore.getState().permissionMode).toBe('plan');
      expect(useChatStore.getState().permissionTouched).toBe(true);
    });

    it('a stream:status without a mode leaves the conversation\'s mode on the default chain', () => {
      useChatStore.setState({ isStreaming: false, permissionMode: 'auto', permissionTouched: false });
      useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1' });
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1' });

      expect(useChatStore.getState().permissionTouched).toBe(false);
    });

    // RU-03.2.1 v2 verify5 신규-진행중모델: a running or just-ended join (a fork the screen
    // followed, a conversation re-entered mid-turn) sends no stream:history selection — its
    // stream:status carries the conversation's pick, restored by the same rule.
    it('a running join\'s stream:status restores the conversation\'s model / effort pick and pins it', () => {
      // The conversation switch reset the axes to the default chain.
      useChatStore.setState({ isStreaming: false, selectedModel: 'opus', modelTouched: false, selectedEffort: 'high', effortTouched: false });
      useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1' });
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1', claudeModel: 'haiku', claudeEffort: 'low' });

      const s = useChatStore.getState();
      expect(s.selectedModel).toBe('haiku');
      expect(s.modelTouched).toBe(true); // the next send goes out as an explicit pick
      expect(s.selectedEffort).toBe('low');
      expect(s.effortTouched).toBe(true);
    });

    it('a running join\'s stream:status selection yields to a pick made in this view, and another conversation\'s is ignored', () => {
      useChatStore.setState({ isStreaming: false, selectedModel: 'opus', modelTouched: false, selectedEffort: 'high', effortTouched: false });
      useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1' });
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: true, sessionId: 'session-other', claudeModel: 'haiku', claudeEffort: 'low' });
      expect(useChatStore.getState().selectedModel).toBe('opus');
      expect(useChatStore.getState().modelTouched).toBe(false);

      useChatStore.getState().setSelectedModel('sonnet');
      mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1', claudeModel: 'haiku' });
      expect(useChatStore.getState().selectedModel).toBe('sonnet');
    });

    it("brings back the error card the session's latest turn ended on (re-entry)", () => {
      useChatStore.setState({ isStreaming: false, lastResultError: null });
      useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1' });

      renderHook(() => useStreaming());

      const card = { subtype: 'error_api_rate_limit', result: "You've hit your session limit · resets 12am (Asia/Seoul)" };
      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1', lastResultError: card });

      expect(useChatStore.getState().lastResultError).toEqual(card);
    });

    it('drops a card the tab still shows when the server says a later turn ran', () => {
      useChatStore.setState({ isStreaming: false, lastResultError: { subtype: 'error', result: 'old failure' } });
      useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1' });

      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1' });

      expect(useChatStore.getState().lastResultError).toBeNull();
    });

    it("ignores another session's card (rapid switch)", () => {
      useChatStore.setState({ isStreaming: false, lastResultError: null });
      useMessageStore.setState({ messages: [], currentProjectSlug: 'test-project', currentSessionId: 'session-1' });

      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: 'other-session', lastResultError: { subtype: 'error', result: 'x' } });

      expect(useChatStore.getState().lastResultError).toBeNull();
    });
  });

  describe('handleStreamStatus — history load failure', () => {
    /** A conversation just opened and asked for (Story 66.4: unknown → loading). */
    const openLoading = () => {
      useMessageStore.getState().openSession('test-project', 'session-1', false);
      useMessageStore.getState().markHistoryLoading('session-1');
    };

    it('surfaces the server load-error state instead of clearing to the empty view', () => {
      openLoading();

      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1', historyLoadFailed: true });

      const state = useMessageStore.getState();
      expect(state.isLoading).toBe(false);
      expect(state.error).toBe('server');
      expect(state.loadState).toBe('failed');
    });

    // Story 66.4 (SM decision 5): the old rule — a status clears a prior load error —
    // let a running turn's join (status before its history) end loading on an empty list.
    it('a status alone does not recover a timed-out load; the conversation\'s history does', () => {
      openLoading();
      useMessageStore.getState().setLoadError('session-1', 'timeout');

      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1' });
      expect(useMessageStore.getState().error).toBe('timeout');

      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: [{ id: 'm1', type: 'user', content: 'hi', timestamp: '2026-12-31T00:00:00Z' }] });
      const state = useMessageStore.getState();
      expect(state.loadState).toBe('loaded');
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  // Story 66.4 — the five states (SM decision 5) as the join's answers move them.
  describe('history load state (Story 66.4)', () => {
    const SID = 'session-1';
    const msg = (id: string, type: 'user' | 'assistant' = 'user') => ({ id, type, content: id, timestamp: '2026-12-31T00:00:00Z' });

    beforeEach(() => {
      useMessageStore.getState().openSession('test-project', SID, false);
      useMessageStore.getState().markHistoryLoading(SID);
    });

    it('a status — active or not, with or without historyPending — keeps loading', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: false, sessionId: SID });
      expect(useMessageStore.getState().loadState).toBe('loading');
      mockSocket.trigger('stream:status', { active: true, sessionId: SID, historyPending: true });
      expect(useMessageStore.getState().loadState).toBe('loading');
      expect(useMessageStore.getState().isLoading).toBe(true);
    });

    it('an empty history is the server\'s word: the empty state', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:history', { sessionId: SID, messages: [], edition: 1 });

      const state = useMessageStore.getState();
      expect(state.loadState).toBe('empty');
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });

    it('historyPending moves an unknown conversation to loading, never a shown one', () => {
      useMessageStore.getState().openSession('test-project', SID, false);
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:status', { active: true, sessionId: SID, historyPending: true });
      expect(useMessageStore.getState().loadState).toBe('loading');

      mockSocket.trigger('stream:history', { sessionId: SID, messages: [msg('h1')] });
      mockSocket.trigger('stream:status', { active: true, sessionId: SID, historyPending: true });
      expect(useMessageStore.getState().loadState).toBe('loaded');
      expect(useMessageStore.getState().messages.map((m) => m.id)).toEqual(['h1']);
    });

    it('a late failure never takes down a conversation the screen shows', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: SID, messages: [msg('h1')] });

      mockSocket.trigger('stream:status', { active: false, sessionId: SID, historyLoadFailed: true });
      mockSocket.trigger('stream:history', { sessionId: SID, messages: [], historyLoadFailed: true });

      const state = useMessageStore.getState();
      expect(state.loadState).toBe('loaded');
      expect(state.error).toBeNull();
      expect(state.messages.map((m) => m.id)).toEqual(['h1']);
    });

    it('a failed read the running turn\'s join waited for is the error state, and sets no canonical', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:history', { sessionId: SID, messages: [], historyLoadFailed: true });

      const state = useMessageStore.getState();
      expect(state.loadState).toBe('failed');
      expect(state.error).toBe('server');
      expect(getCanonicalBaseline()).toBeNull();
    });

    it('a history that comes after the running turn\'s replay goes in front of the turn\'s entries', () => {
      renderHook(() => useStreaming());
      // The replay put the running turn's prompt in the list before the history came.
      useMessageStore.getState().addMessages([msg('turn-prompt')]);

      mockSocket.trigger('stream:history', { sessionId: SID, messages: [msg('h1'), msg('h2', 'assistant')], edition: 3 });

      const state = useMessageStore.getState();
      expect(state.messages.map((m) => m.id)).toEqual(['h1', 'h2', 'turn-prompt']);
      expect(state.loadState).toBe('loaded');
      // The canonical (the diff base) is the server's history alone.
      expect(getCanonicalBaseline()?.messages.map((m) => m.id)).toEqual(['h1', 'h2']);
    });

    it('an empty history after the replay keeps the running turn\'s entries (a new conversation\'s first turn)', () => {
      renderHook(() => useStreaming());
      useMessageStore.getState().addMessages([msg('turn-prompt')]);

      mockSocket.trigger('stream:history', { sessionId: SID, messages: [], edition: 1 });

      const state = useMessageStore.getState();
      expect(state.loadState).toBe('empty');
      expect(state.messages.map((m) => m.id)).toEqual(['turn-prompt']);
    });

    it('a re-join\'s history replaces a settled list (as before)', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: SID, messages: [msg('h1')] });
      useMessageStore.getState().addMessages([msg('local')]);

      mockSocket.trigger('stream:history', { sessionId: SID, messages: [msg('h1'), msg('h2', 'assistant')] });

      expect(useMessageStore.getState().messages.map((m) => m.id)).toEqual(['h1', 'h2']);
    });

    it('read-progress notices count for the open conversation only', () => {
      renderHook(() => useStreaming());

      mockSocket.trigger('session:history-progress', { sessionId: SID, bytesRead: 1024 });
      mockSocket.trigger('session:history-progress', { sessionId: 'other-session', bytesRead: 2048 });
      mockSocket.trigger('session:history-progress', { sessionId: SID, bytesRead: 4096 });

      expect(useMessageStore.getState().historyProgress).toBe(2);
    });
  });

  // RU-03.2.1 v2 verify23 #29: the join's answer carries the conversation's runner owner —
  // the screen reads it there, not from its session-list window.
  describe('handleStreamStatus — the runner owner of the join answer', () => {
    beforeEach(() => { useSessionStore.setState({ viewedRunnerOwner: null }); });
    const OWNER = { instanceId: 'inst-1', displayName: 'batch #1' };

    it.each([true, false])('keeps the reported owner as the viewed one (active: %s)', (active) => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:status', { active, sessionId: 'session-1', runnerOwner: OWNER });
      expect(useSessionStore.getState().viewedRunnerOwner).toEqual({ sessionId: 'session-1', owner: OWNER });
    });

    it('an unowned answer (null) is kept as unowned; an answer without the field leaves the value', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1', runnerOwner: null });
      expect(useSessionStore.getState().viewedRunnerOwner).toEqual({ sessionId: 'session-1', owner: null });

      useSessionStore.setState({ viewedRunnerOwner: { sessionId: 'session-1', owner: OWNER } });
      mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1' });
      expect(useSessionStore.getState().viewedRunnerOwner).toEqual({ sessionId: 'session-1', owner: OWNER });
    });

    it('a late answer for the conversation this screen left is not kept', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:status', { active: false, sessionId: 'session-left', runnerOwner: OWNER });
      expect(useSessionStore.getState().viewedRunnerOwner).toBeNull();
    });
  });

  describe('buffer-replay task-notification restore (sleep/wake loss)', () => {
    const taskEvent = {
      event: 'system:task-notification',
      data: { taskId: 'task-1', status: 'completed', summary: 'build done', toolUseId: 'tu-1' },
    };

    it('restores a notification history does not hold yet (fired while the socket was dead)', () => {
      useMessageStore.setState({ messages: [], currentSessionId: 'session-1', currentProjectSlug: 'p' });
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', { sessionId: 'session-1', events: [taskEvent] });

      const segs = useChatStore.getState().streamingSegments;
      expect(segs.some((s) => s.type === 'task_notification' && (s as { toolUseId?: string }).toolUseId === 'tu-1')).toBe(true);
    });

    it('skips a notification whose confirmed card is already in the authoritative history', () => {
      useMessageStore.setState({
        messages: [{
          id: 'hist-1',
          type: 'task_notification',
          content: 'build done',
          timestamp: '2026-08-28T00:00:00Z',
          taskStatus: 'completed',
          taskToolUseId: 'tu-1',
        }],
        currentSessionId: 'session-1',
        currentProjectSlug: 'p',
      });
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', { sessionId: 'session-1', events: [taskEvent] });

      expect(useChatStore.getState().streamingSegments.some((s) => s.type === 'task_notification')).toBe(false);
    });

    it('carries an unconfirmed card across a message:complete turn boundary inside the replay', () => {
      useMessageStore.setState({ messages: [], currentSessionId: 'session-1', currentProjectSlug: 'p' });
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          taskEvent,
          { event: 'message:complete', data: { id: 'msg-1', sessionId: 'session-1' } },
        ],
      });

      const segs = useChatStore.getState().streamingSegments;
      expect(segs.some((s) => s.type === 'task_notification' && (s as { toolUseId?: string }).toolUseId === 'tu-1')).toBe(true);
    });

    it('keeps the conservative skip for a notification without a toolUseId', () => {
      useMessageStore.setState({ messages: [], currentSessionId: 'session-1', currentProjectSlug: 'p' });
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [{ event: 'system:task-notification', data: { taskId: 'task-2', status: 'completed', summary: 'no id' } }],
      });

      expect(useChatStore.getState().streamingSegments.some((s) => s.type === 'task_notification')).toBe(false);
    });
  });

  describe('reconnection timeout (Story 18.3)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps an active turn after repeated reconnects receive a status reply', () => {
      useChatStore.getState().startStreaming('session-1', 'msg-1');
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('connect');
        vi.advanceTimersByTime(2000);
        mockSocket.trigger('connect');
        mockSocket.trigger('stream:status', { sessionId: 'session-1', active: true });
        vi.advanceTimersByTime(10000);
      });

      expect(useChatStore.getState().isStreaming).toBe(true);
    });

    it('does not finalize a turn while disconnected after a reconnect attempt', () => {
      useChatStore.getState().startStreaming('session-1', 'msg-1');
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('connect');
        vi.advanceTimersByTime(2000);
        mockSocket.trigger('disconnect');
        vi.advanceTimersByTime(10000);
      });

      expect(useChatStore.getState().isStreaming).toBe(true);
    });

    it('TC-R6: triggers completeStreaming after 10s timeout when no stream:status received', () => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'partial' }],
        streamingStartedAt: new Date(),
      });
      useMessageStore.setState({
        messages: [],
        currentProjectSlug: 'test-project',
        currentSessionId: 'session-1',
      });

      renderHook(() => useStreaming());

      // Simulate reconnection
      mockSocket.trigger('connect');

      // Story 66.1: the chat screen re-joins the conversation, once per connection — the
      // streaming hook only arms its give-up watch (it used to send a second session:join).
      expect(mockSocket.emit).not.toHaveBeenCalledWith('session:join', 'session-1', 'test-project');

      // Before timeout: still streaming
      expect(useChatStore.getState().isStreaming).toBe(true);

      // Advance time by 10 seconds
      vi.advanceTimersByTime(10000);

      // After timeout: streaming should be completed
      expect(useChatStore.getState().isStreaming).toBe(false);

    });

    it('TC-R7: cancels timeout when stream:status is received', () => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'partial' }],
        streamingStartedAt: new Date(),
      });
      useMessageStore.setState({
        messages: [
          { id: 'msg-1', type: 'user', content: 'hello', timestamp: new Date().toISOString() },
        ] as ReturnType<typeof useMessageStore.getState>['messages'],
        currentProjectSlug: 'test-project',
        currentSessionId: 'session-1',
      });

      renderHook(() => useStreaming());

      // Simulate reconnection
      mockSocket.trigger('connect');

      // Receive stream:status before timeout
      mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1' });

      // Advance time past the timeout threshold
      vi.advanceTimersByTime(10000);

      // Should still be streaming (restored by active: true, not timed out)
      expect(useChatStore.getState().isStreaming).toBe(true);
    });

    it('salvages a live, not-yet-persisted turn into the message store when the 10s reconnect timeout fires (mobile sleep/wake disappearance guard)', () => {
      // The assistant's in-flight answer lives ONLY in streamingSegments (the live preview).
      // It has NOT been persisted to the message store — no stream:complete-messages and no
      // stream:history have landed yet. This is the state across a mobile sleep: the socket
      // dropped before the turn was confirmed.
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'SURVIVE-ME' }],
        streamingStartedAt: new Date(),
      });
      useMessageStore.setState({
        messages: [],
        currentProjectSlug: 'test-project',
        currentSessionId: 'session-1',
      });

      renderHook(() => useStreaming());

      // Wake → socket reconnects → the 10s give-up timeout is armed. The re-join itself is the
      // chat screen's, once per connection (Story 66.1) — not sent from here.
      mockSocket.trigger('connect');
      expect(mockSocket.emit).not.toHaveBeenCalledWith('session:join', 'session-1', 'test-project');

      // The server's stream:history / stream:status never arrives in time (slow response,
      // reconnect flap, or empty history). The give-up timeout fires its synthesized active:false.
      vi.advanceTimersByTime(10000);

      // Teardown ran: streaming ended and the live preview was wiped.
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().streamingSegments).toEqual([]);

      // The give-up path salvages the live segments into the message store BEFORE teardown, so the
      // turn survives instead of vanishing. (Before the fix this was empty — the turn was lost.)
      const persisted = useMessageStore.getState().messages.map((m) => m.content).join('\n');
      expect(persisted).toContain('SURVIVE-ME');
    });
  });

  // Story 47.5: stopping must not read as "the button that erases the answer so far".
  // The confirmed copy is skipped only when the stream was replaced, which is exactly the window
  // this watchdog runs in — so the salvage here is the last line of defense, and the identity guard
  // keeps that salvage from misfiring onto the NEXT turn.
  describe('stop watchdog (Story 47.5)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const startTurn = (content: string, messageId = 'msg-1') => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: messageId,
        streamingSegments: [{ type: 'text', content }],
        streamingStartedAt: new Date(),
      });
      useMessageStore.setState({
        messages: [],
        currentProjectSlug: 'test-project',
        currentSessionId: 'session-1',
      });
    };

    it('salvages the live answer into history when no confirmed copy arrives within 10s', () => {
      startTurn('STOPPED-BUT-VISIBLE');
      renderHook(() => useStreaming());

      // User pressed stop → the server broadcasts stream:detached to every viewer.
      mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });

      // Nothing is torn down yet — the live preview stays while the confirmed copy is awaited.
      expect(useChatStore.getState().isStreaming).toBe(true);

      // The confirmed copy never lands (the turn was replaced server-side), so the watchdog fires.
      vi.advanceTimersByTime(10_000);

      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().streamingSegments).toEqual([]);

      const messages = useMessageStore.getState().messages;
      // (1) the content the user was looking at is still there
      expect(messages.map((m) => m.content).join('\n')).toContain('STOPPED-BUT-VISIBLE');
      // (2) under the shared id convention, so a later authoritative reload can replace it
      expect(messages.map((m) => m.id)).toContain('msg-1-text-0');
    });

    it('keeps text that streamed in during the 10s window (frame buffer flushed, not discarded)', async () => {
      startTurn('BEFORE-STOP');
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });

      // The stop has not reached the engine yet — chunks keep arriving and sit in the frame buffer.
      mockSocket.trigger('message:chunk', {
        sessionId: 'session-1',
        messageId: 'msg-1',
        content: ' AFTER-STOP',
        done: false,
      });

      vi.advanceTimersByTime(10_000);

      const persisted = useMessageStore.getState().messages.map((m) => m.content).join('\n');
      expect(persisted).toContain('BEFORE-STOP');
      expect(persisted).toContain('AFTER-STOP');
    });

    it('does not salvage when the confirmed copy arrives — the authoritative copy wins', () => {
      startTurn('LIVE-DRAFT');
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        aborted: true,
        messages: [
          { id: 'confirmed-1', type: 'assistant', content: 'CONFIRMED-COPY', timestamp: new Date().toISOString() },
        ],
      });

      expect(useChatStore.getState().isStreaming).toBe(false);

      // Watchdog was cleared — firing it now must not append a second, live-derived copy.
      vi.advanceTimersByTime(10_000);

      const contents = useMessageStore.getState().messages.map((m) => m.content);
      expect(contents).toContain('CONFIRMED-COPY');
      expect(contents.join('\n')).not.toContain('LIVE-DRAFT');
      expect(useMessageStore.getState().messages.filter((m) => m.type === 'assistant')).toHaveLength(1);
    });

    it('no-ops when the turn was replaced before it fired — the next turn keeps streaming (identity guard)', () => {
      startTurn('OLD-TURN');
      renderHook(() => useStreaming());

      mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });

      // The stop lands and the user immediately sends again — a NEW turn is now streaming.
      act(() => {
        useChatStore.getState().completeStreaming();
        useChatStore.getState().startStreaming('session-1', 'msg-2');
      });
      useChatStore.setState({ streamingSegments: [{ type: 'text', content: 'NEW-TURN-IN-PROGRESS' }] });

      vi.advanceTimersByTime(10_000);

      // The new turn must not be force-completed...
      expect(useChatStore.getState().isStreaming).toBe(true);
      expect(useChatStore.getState().streamingSegments).toHaveLength(1);
      // ...and its IN-PROGRESS output must not be recorded as a finished answer.
      const persisted = useMessageStore.getState().messages.map((m) => m.content).join('\n');
      expect(persisted).not.toContain('NEW-TURN-IN-PROGRESS');
    });
  });

  // Story 25.11: session:forked event handler
  // RU-01.2.2 v2 #1: the screen moved from session-0 to session-1, but the
  // server still delivers session-0's events until it handles the join.
  describe('events from the conversation this screen just left', () => {
    const resultErrorCards = () => useChatStore.getState().streamingSegments.filter((s) => s.type === 'result_error');

    it("ignores the left conversation's permission mode change, applies the shown one's", () => {
      useChatStore.setState({ permissionMode: 'default' });
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('permission:mode-change', { mode: 'bypassPermissions', sessionId: 'session-0' });
      });
      expect(useChatStore.getState().permissionMode).toBe('default');

      act(() => {
        mockSocket.trigger('permission:mode-change', { mode: 'plan', sessionId: 'session-1' });
      });
      expect(useChatStore.getState().permissionMode).toBe('plan');
      // RU-03.2.1 v2 verify4 #18: another viewer's change decides this conversation's mode.
      expect(useChatStore.getState().permissionTouched).toBe(true);
    });

    it("ignores the left conversation's error card, draws the shown one's", () => {
      useChatStore.setState({ lastResultError: null });
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('result:error', { subtype: 'error_during_execution', result: 'boom', sessionId: 'session-0' });
      });
      expect(resultErrorCards()).toHaveLength(0);
      expect(useChatStore.getState().lastResultError).toBeNull();

      act(() => {
        mockSocket.trigger('result:error', { subtype: 'error_during_execution', result: 'boom', sessionId: 'session-1' });
      });
      expect(resultErrorCards()).toHaveLength(1);
    });

    it("accepts a codex birth's new id the stream follows before the page moves", () => {
      useChatStore.setState({ isStreaming: true, streamingSessionId: 'thread-1' });
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('result:error', { subtype: 'error_during_execution', result: 'boom', sessionId: 'thread-1' });
      });
      expect(resultErrorCards()).toHaveLength(1);
    });
  });

  describe('session:forked event', () => {
    it('sets forkedSessionId in chatStore when session:forked is received', () => {
      // Set currentSessionId to match originalSessionId so the handler accepts the event
      useMessageStore.setState({ currentSessionId: 'session-1' });

      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('session:forked', {
          sessionId: 'new-forked-session-id',
          originalSessionId: 'session-1',
          model: 'claude-4',
        });
      });

      expect(useChatStore.getState().forkedSessionId).toBe('new-forked-session-id');
    });
  });

  // Epic 41 (Story 41.5): fork navigation single-owner — a codex fork init
  // emits session:forked (never session:created), so ONLY the forkedSessionId
  // flow navigates; the birth-rekey marker must stay untouched (a set marker
  // would fire the replace-navigation too — double navigation).
  describe('codex fork navigation single-owner (Story 41.5)', () => {
    it('session:forked sets forkedSessionId WITHOUT setting the rekeyedSessionId marker', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        rekeyedSessionId: null,
        forkedSessionId: null,
      });

      act(() => {
        mockSocket.trigger('session:forked', {
          sessionId: 'forked-codex-thread',
          originalSessionId: 'session-1',
          provider: 'codex',
        });
      });

      expect(useChatStore.getState().forkedSessionId).toBe('forked-codex-thread');
      expect(useChatStore.getState().rekeyedSessionId).toBeNull();
    });
  });

  // Story 57.2 — turn-end diff: applied to the canonical baseline, then the same
  // full-replace path; mismatches hold the turn end and resync.
  describe('turn-end diff (Story 57.2)', () => {
    const m = (id: string, content = `c-${id}`) =>
      ({ id, type: 'assistant' as const, content, timestamp: '2026-10-03T00:00:00.000Z' });
    const canonical1 = [m('u1'), m('a1')];
    const canonical2 = [m('u1'), m('a1'), m('u2'), m('a2')];

    const streaming = () => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'LIVE' }],
        streamingStartedAt: new Date(),
      });
    };

    beforeEach(() => {
      setCanonicalBaseline(null);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('a full send with an edition becomes the baseline; an edition-less one clears it', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical1, edition: 7 });
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 7, windowStart: 0, messages: canonical1 });
      // Older server: no edition → no base.
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical1 });
      expect(getCanonicalBaseline()).toBeNull();
      // An EMPTY canonical is still a base (the screen is left alone, the base is not).
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: [], edition: 8 });
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 8, windowStart: 0, messages: [] });
    });

    it('applies a matching diff and ends the turn exactly like a full replace (local entries cleared)', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical1, edition: 1 });
      streaming();
      // Locally appended during the turn — the full replace drops these; so must the diff path.
      act(() => useMessageStore.getState().addUserMessage('u2 typed here'));

      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        diff: { fromEdition: 1, toEdition: 2, start: 2, deleteCount: 0, insert: [m('u2'), m('a2')] },
        usage: { inputTokens: 1, outputTokens: 1, totalCostUSD: 0.5, contextWindow: 1000, model: 'claude-x' },
      });

      expect(useMessageStore.getState().messages).toEqual(canonical2);
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().streamingSegments).toHaveLength(0);
      expect(useChatStore.getState().contextUsage?.totalCostUSD).toBe(0.5);
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 2, windowStart: 0, messages: canonical2 });
      expect(mockSocket.emit).not.toHaveBeenCalledWith('stream:resync', expect.anything());
    });

    it('aborted diff: the abort card goes after the applied canonical (same as after a full array)', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical1, edition: 1 });
      streaming();
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        aborted: true,
        diff: { fromEdition: 1, toEdition: 2, start: 2, deleteCount: 0, insert: [m('u2')] },
      });
      const shown = useMessageStore.getState().messages;
      expect(shown.slice(0, 3)).toEqual([...canonical1, m('u2')]);
      expect(shown[3]).toMatchObject({ type: 'system', subtype: 'abort' });
      // The card is screen-only — the base stays the server canonical.
      expect(getCanonicalBaseline()!.messages).toEqual([...canonical1, m('u2')]);
    });

    describe('the record\'s own stop card (RU-03.1 v2 #31)', () => {
      const person = (id: string) => ({ id, type: 'user' as const, content: `c-${id}`, timestamp: '2026-10-03T00:00:00.000Z' });
      const recorded = (id: string) => ({
        id, type: 'system' as const, subtype: 'abort', content: 'Response was interrupted.',
        timestamp: '2026-10-03T00:00:00.000Z', abortFromTranscript: true,
      });

      it('aborted + the canonical already carries the stop card → exactly one card, in the stopping tab\'s own wording', () => {
        renderHook(() => useStreaming());
        streaming();
        const canonical = [person('u1'), m('a1'), recorded('stop1')];
        mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: canonical, edition: 1 });
        const shown = useMessageStore.getState().messages;
        expect(shown.filter((x) => x.subtype === 'abort')).toHaveLength(1);
        expect(shown[2]).toMatchObject({ id: 'stop1', subtype: 'abort' });
        expect(shown[2].abortFromTranscript).toBeUndefined();
      });

      it('RU-08 v2 #43 · #44: the stopped-turn store\'s card and kept text → the text stays, exactly one card in the stopping tab\'s wording', () => {
        renderHook(() => useStreaming());
        streaming();
        // The server merges a stopped turn's unrecorded text and a neutral card into the
        // canonical (stoppedTurnStore) — the same shape as the record's own card.
        const canonical = [
          person('u1'),
          { id: 'stopped-s-2026-10-03T00:00:01.000Z-text-0', type: 'assistant' as const, content: 'Paragraph 1: al', timestamp: '2026-10-03T00:00:00.000Z' },
          recorded('stopped-s-2026-10-03T00:00:01.000Z'),
        ];
        mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: canonical, edition: 1 });
        const shown = useMessageStore.getState().messages;
        expect(shown).toHaveLength(3);
        expect(shown[1]).toMatchObject({ type: 'assistant', content: 'Paragraph 1: al' });
        expect(shown.filter((x) => x.subtype === 'abort')).toHaveLength(1);
        expect(shown[2].abortFromTranscript).toBeUndefined();
      });

      it('aborted + no recorded card (a turn end that could not re-read the record) → the live card is appended, as before', () => {
        renderHook(() => useStreaming());
        streaming();
        mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: [person('u1'), m('a1')], edition: 1 });
        const shown = useMessageStore.getState().messages;
        expect(shown).toHaveLength(3);
        expect(shown[2]).toMatchObject({ type: 'system', subtype: 'abort' });
      });

      it('a recorded card from an earlier turn does not stand in for this turn\'s stop', () => {
        renderHook(() => useStreaming());
        streaming();
        const canonical = [person('u1'), m('a1'), recorded('stop1'), person('u2'), m('a2')];
        mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: canonical, edition: 1 });
        const shown = useMessageStore.getState().messages;
        expect(shown.filter((x) => x.subtype === 'abort')).toHaveLength(2);
        expect(shown[5]).toMatchObject({ subtype: 'abort' });
      });

      it('the next turn\'s canonical keeps the stopped turn\'s card (from the record)', () => {
        renderHook(() => useStreaming());
        streaming();
        mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: [person('u1'), m('a1'), recorded('stop1')], edition: 1 });
        streaming();
        mockSocket.trigger('stream:complete-messages', {
          sessionId: 'session-1',
          diff: { fromEdition: 1, toEdition: 2, start: 3, deleteCount: 0, insert: [person('u2'), m('a2')] },
        });
        const shown = useMessageStore.getState().messages;
        expect(shown.map((x) => x.id)).toEqual(['u1', 'a1', 'stop1', 'u2', 'a2']);
        expect(shown[2].abortFromTranscript).toBe(true);
      });

      it('RU-08 v2 #46 · #47: the stopping tab keeps "canceled by user" — its card-less turn end, then the next canonical with the store\'s card', () => {
        renderHook(() => useStreaming());
        streaming();
        // #47: the stopping socket's turn end comes without the turn's card, flagged.
        mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', aborted: true, messages: [person('u1'), m('a1')], edition: 7 });
        let shown = useMessageStore.getState().messages;
        expect(shown.filter((x) => x.subtype === 'abort')).toHaveLength(1);
        expect(shown[2].abortFromTranscript).toBeUndefined();
        // #46: the next canonical (full — its record edition is its own) holds the store's
        // card without the neutral mark; no flag. Still one card, still "canceled by user".
        streaming();
        const personStop = { ...recorded('stopped-s-1'), abortFromTranscript: undefined };
        mockSocket.trigger('stream:complete-messages', {
          sessionId: 'session-1', messages: [person('u1'), m('a1'), personStop, person('u2'), m('a2')], edition: 8,
        });
        shown = useMessageStore.getState().messages;
        expect(shown.map((x) => x.id)).toEqual(['u1', 'a1', 'stopped-s-1', 'u2', 'a2']);
        expect(shown[2].abortFromTranscript).toBeUndefined();
      });
    });

    it.each([
      ['no baseline', null],
      ['a different session', { sessionId: 'session-9', edition: 1 }],
      ['a different edition (late join / out of order / lost)', { sessionId: 'session-1', edition: 5 }],
    ])('mismatch (%s) → resync, turn end held until the canonical arrives', (_label, base) => {
      renderHook(() => useStreaming());
      if (base) setCanonicalBaseline({ ...base, windowStart: 0, messages: canonical1 });
      streaming();

      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        aborted: true,
        diff: { fromEdition: 1, toEdition: 2, start: 2, deleteCount: 0, insert: [m('u2'), m('a2')] },
        usage: { inputTokens: 1, outputTokens: 1, totalCostUSD: 0.25, contextWindow: 1000 },
      });
      expect(mockSocket.emit).toHaveBeenCalledWith('stream:resync', 'session-1');
      // Live view stays until the canonical lands — no blank between.
      expect(useChatStore.getState().isStreaming).toBe(true);

      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical2, edition: 2 });
      const shown = useMessageStore.getState().messages;
      expect(shown.slice(0, 4)).toEqual(canonical2);
      expect(shown[4]).toMatchObject({ subtype: 'abort' }); // held side field applied
      expect(useChatStore.getState().contextUsage?.totalCostUSD).toBe(0.25);
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 2, windowStart: 0, messages: canonical2 });
    });

    it('resync never answered → the turn ends after 10s with the live answer salvaged (no stuck streaming)', () => {
      vi.useFakeTimers();
      renderHook(() => useStreaming());
      streaming();
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        diff: { fromEdition: 1, toEdition: 2, start: 0, deleteCount: 0, insert: [] },
      });
      expect(useChatStore.getState().isStreaming).toBe(true);
      vi.advanceTimersByTime(10_000);
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useMessageStore.getState().messages.map((x) => x.content).join('\n')).toContain('LIVE');
    });

    it('a late resync reply after the timeout is a plain history (no second turn end)', () => {
      vi.useFakeTimers();
      renderHook(() => useStreaming());
      streaming();
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        aborted: true,
        diff: { fromEdition: 1, toEdition: 2, start: 0, deleteCount: 0, insert: [] },
      });
      vi.advanceTimersByTime(10_000);
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical2, edition: 2 });
      // Replaced by the canonical, but the held abort card is not replayed.
      expect(useMessageStore.getState().messages).toEqual(canonical2);
    });

    it('the stop watchdog is disarmed by a diff-form turn end (same event name)', () => {
      vi.useFakeTimers();
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical1, edition: 1 });
      streaming();
      mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        aborted: true,
        diff: { fromEdition: 1, toEdition: 2, start: 2, deleteCount: 0, insert: [m('a1b', 'CONFIRMED')] },
      });
      expect(useChatStore.getState().isStreaming).toBe(false);
      vi.advanceTimersByTime(10_000);
      // No salvage of the live draft on top of the confirmed copy.
      expect(useMessageStore.getState().messages.map((x) => x.content).join('\n')).not.toContain('LIVE');
    });

    // SR-A v2 #9: a runner's next step (or another tab) opens turn B inside A's resync round trip.
    it('a late resync reply after the next turn opened leaves that turn running', async () => {
      vi.useFakeTimers();
      renderHook(() => useStreaming());
      streaming();
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        diff: { fromEdition: 1, toEdition: 2, start: 0, deleteCount: 0, insert: [] },
      });
      expect(useChatStore.getState().isStreaming).toBe(true); // A held for its canonical

      mockSocket.trigger('user:message', { sessionId: 'session-1', content: 'next question', timestamp: '2026-11-01T00:00:01.000Z' });
      mockSocket.trigger('message:chunk', { sessionId: 'session-1', messageId: 'b2', content: 'NEXT-TURN', done: false });
      await act(async () => {});

      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical2, edition: 2 });
      await act(async () => {});

      const s = useChatStore.getState();
      expect(s.isStreaming).toBe(true);
      expect(s.streamingSegments.map((seg) => (seg as { content?: string }).content)).toEqual(['NEXT-TURN']);
      // A was settled from its live answer; the reply still became the diff base for B's end.
      expect(useMessageStore.getState().messages.map((x) => x.content)).toEqual(['LIVE', 'next question']);
      expect(getCanonicalBaseline()).toMatchObject({ sessionId: 'session-1', edition: 2 });
    });

    it('disconnect clears the baseline (the reconnect is a new socket with no server record)', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical1, edition: 1 });
      mockSocket.simulateDisconnect();
      expect(getCanonicalBaseline()).toBeNull();
    });

    it('a full turn end from an older server (no edition) behaves as before and clears the base', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: canonical1, edition: 1 });
      streaming();
      mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', messages: canonical2 });
      expect(useMessageStore.getState().messages).toEqual(canonical2);
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(getCanonicalBaseline()).toBeNull();
    });
  });

  // Story 57.3 — history window: the base remembers where the window starts, diffs
  // shift into it (or resync when they reach before it), earlier pages prepend.
  describe('history window (Story 57.3)', () => {
    const m = (id: string, content = `c-${id}`) =>
      ({ id, type: 'assistant' as const, content, timestamp: '2026-10-03T00:00:00.000Z' });
    // Whole canonical u0..u9; the window starts at 6.
    const whole = Array.from({ length: 10 }, (_, i) => m(`u${i}`));
    const prefix = {
      agentCommands: ['/BMad:agents:pm'], hasBranches: false, onOldBranch: false,
      hasCompactBoundary: true, taskChecklist: [], taskNotificationToolUseIds: ['tu-early'],
    };
    const windowed = { sessionId: 'session-1', messages: whole.slice(6), edition: 1, windowStart: 6, prefix };

    const streaming = () => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content: 'LIVE' }],
        streamingStartedAt: new Date(),
      });
    };

    beforeEach(() => {
      setCanonicalBaseline(null);
      useMessageStore.setState({ currentSessionId: 'session-1', currentProjectSlug: 'p', messages: [], windowStart: 0, prefixSummary: null, isLoadingPrefix: false });
      mockSocket.connected = true;
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('a windowed history sets the base window and the store window state', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 1, windowStart: 6, messages: whole.slice(6) });
      const state = useMessageStore.getState();
      expect(state.messages).toEqual(whole.slice(6));
      expect(state.windowStart).toBe(6);
      expect(state.prefixSummary).toEqual(prefix);
    });

    it('a re-delivered window (reconnect / app resume / watchdog replay) replaces loaded earlier pages', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      void useMessageStore.getState().requestEarlierMessages();
      mockSocket.trigger('stream:history-prefix', { sessionId: 'session-1', edition: 1, start: 0, messages: whole.slice(0, 6) });
      expect(useMessageStore.getState().messages).toEqual(whole);
      mockSocket.trigger('stream:history', { ...windowed, edition: 2 });
      expect(useMessageStore.getState().messages).toEqual(whole.slice(6));
      expect(useMessageStore.getState().windowStart).toBe(6);
    });

    it('a diff inside the window is shifted into window coordinates and applied', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      streaming();
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        diff: { fromEdition: 1, toEdition: 2, start: 9, deleteCount: 1, insert: [m('u9', 'edited'), m('u10')] },
      });
      const expected = [...whole.slice(6, 9), m('u9', 'edited'), m('u10')];
      expect(useMessageStore.getState().messages).toEqual(expected);
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 2, windowStart: 6, messages: expected });
      // The window and its summary are untouched by a diff.
      expect(useMessageStore.getState().windowStart).toBe(6);
      expect(useMessageStore.getState().prefixSummary).toEqual(prefix);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('stream:resync', expect.anything());
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it('a diff reaching before the window → resync; the reply (window + summary) ends the turn', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      streaming();
      mockSocket.trigger('stream:complete-messages', {
        sessionId: 'session-1',
        aborted: true,
        diff: { fromEdition: 1, toEdition: 2, start: 3, deleteCount: 1, insert: [m('u3', 'rewritten')] },
      });
      expect(mockSocket.emit).toHaveBeenCalledWith('stream:resync', 'session-1');
      expect(useChatStore.getState().isStreaming).toBe(true);
      expect(useMessageStore.getState().messages).toEqual(whole.slice(6)); // diff not applied

      const newPrefix = { ...prefix, agentCommands: [] };
      mockSocket.trigger('stream:history', { ...windowed, edition: 2, prefix: newPrefix });
      const shown = useMessageStore.getState().messages;
      expect(shown.slice(0, 4)).toEqual(whole.slice(6));
      expect(shown[4]).toMatchObject({ subtype: 'abort' });
      expect(useMessageStore.getState().prefixSummary).toEqual(newPrefix);
      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it('a full-form turn end resets the window to the whole conversation', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      streaming();
      mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', messages: whole, edition: 5 });
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 5, windowStart: 0, messages: whole });
      expect(useMessageStore.getState().windowStart).toBe(0);
      expect(useMessageStore.getState().prefixSummary).toBeNull();
    });

    it('earlier page: one request at a time, prepended to base and list in one update', async () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      act(() => useMessageStore.getState().addUserMessage('local tail'));

      const first = useMessageStore.getState().requestEarlierMessages();
      const second = useMessageStore.getState().requestEarlierMessages();
      expect(second).toBe(first);
      const requests = mockSocket.emit.mock.calls.filter(([ev]) => ev === 'stream:load-prefix');
      expect(requests).toEqual([['stream:load-prefix', { sessionId: 'session-1', edition: 1, before: 6 }]]);
      expect(useMessageStore.getState().isLoadingPrefix).toBe(true);

      const commits: Array<{ count: number; loading: boolean }> = [];
      const unsub = useMessageStore.subscribe((st) => commits.push({ count: st.messages.length, loading: st.isLoadingPrefix }));
      mockSocket.trigger('stream:history-prefix', { sessionId: 'session-1', edition: 1, start: 2, messages: whole.slice(2, 6), prefix: { ...prefix, agentCommands: [] } });
      unsub();
      await expect(first).resolves.toBe(true);
      // Prepend and loading-off are a single commit (the scroll keeper reads the new height then).
      expect(commits).toEqual([{ count: 9, loading: false }]);
      const state = useMessageStore.getState();
      expect(state.messages.slice(0, 8)).toEqual(whole.slice(2));
      expect(state.messages[8]).toMatchObject({ content: 'local tail' });
      expect(state.windowStart).toBe(2);
      expect(state.prefixSummary!.agentCommands).toEqual([]);
      expect(getCanonicalBaseline()).toEqual({ sessionId: 'session-1', edition: 1, windowStart: 2, messages: whole.slice(2) });
      // Untouched messages keep their objects (render reference stability).
      expect(state.messages[4]).toBe(windowed.messages[0]);
    });

    it.each([
      ['stale', { sessionId: 'session-1', stale: true }],
      ['another edition', { sessionId: 'session-1', edition: 9, start: 0, messages: whole.slice(0, 6) }],
      ['not ending at the window start', { sessionId: 'session-1', edition: 1, start: 0, messages: whole.slice(0, 5) }],
    ])('earlier page dropped when %s — only the loading flag clears', async (_label, reply) => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      const pending = useMessageStore.getState().requestEarlierMessages();
      mockSocket.trigger('stream:history-prefix', reply);
      await expect(pending).resolves.toBe(false);
      expect(useMessageStore.getState().messages).toEqual(whole.slice(6));
      expect(useMessageStore.getState().isLoadingPrefix).toBe(false);
      expect(getCanonicalBaseline()!.windowStart).toBe(6);
    });

    it('earlier page never answered → loading clears after 10s; nothing to ask without a window', async () => {
      vi.useFakeTimers();
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      const pending = useMessageStore.getState().requestEarlierMessages();
      vi.advanceTimersByTime(10_000);
      await expect(pending).resolves.toBe(false);
      expect(useMessageStore.getState().isLoadingPrefix).toBe(false);

      mockSocket.trigger('stream:history', { sessionId: 'session-1', messages: whole, edition: 3 });
      mockSocket.emit.mockClear();
      await expect(useMessageStore.getState().requestEarlierMessages()).resolves.toBe(false);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('stream:load-prefix', expect.anything());
    });

    it('disconnect abandons an in-flight earlier-page request', async () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      const pending = useMessageStore.getState().requestEarlierMessages();
      mockSocket.simulateDisconnect();
      await expect(pending).resolves.toBe(false);
      expect(useMessageStore.getState().isLoadingPrefix).toBe(false);
    });

    it('buffer replay: a notification confirmed before the window is not restored again', () => {
      renderHook(() => useStreaming());
      mockSocket.trigger('stream:history', windowed);
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        events: [
          { event: 'system:task-notification', data: { taskId: 't-1', status: 'completed', summary: 'early', toolUseId: 'tu-early' } },
          { event: 'system:task-notification', data: { taskId: 't-2', status: 'completed', summary: 'new', toolUseId: 'tu-new' } },
        ],
      });
      const ids = useChatStore.getState().streamingSegments
        .filter((seg) => seg.type === 'task_notification')
        .map((seg) => (seg as { toolUseId?: string }).toolUseId);
      expect(ids).toEqual(['tu-new']);
    });
  });

  // Story 57.4: the summary result is consumed by the store, not by the target bubble
  // (which may be virtualized out): the target's full message id gets the edit form.
  describe('session:summary-result (Story 57.4)', () => {
    it('opens the target user message\'s edit form seeded with the summary', () => {
      const base = '11111111-2222-4333-8444-555555555555';
      useMessageStore.setState({
        messages: [
          { id: base, type: 'user', content: 'long question', timestamp: 't', parentId: 'p' },
        ],
      });
      useChatStore.setState({ isSummarizing: true, summarizingMessageUuid: base });
      renderHook(() => useStreaming());

      act(() => { mockSocket.trigger('session:summary-result', { messageUuid: base, summary: 'short' }); });

      const s = useChatStore.getState();
      expect(s.isSummarizing).toBe(false);
      expect(s.editingMessageUuid).toBe(base);
      expect(s.editingDraft).toBe('short');
      expect(s.editingIsSummary).toBe(true);
      useChatStore.getState().setEditingMessageUuid(null);
    });
  });

  describe('RU-03.1 v2 verdict findings', () => {
    const runningTurn = (content = 'LIVE') => {
      useChatStore.setState({
        isStreaming: true,
        streamingSessionId: 'session-1',
        streamingMessageId: 'msg-1',
        streamingSegments: [{ type: 'text', content }],
        streamingStartedAt: new Date(),
      });
    };
    /** A hidden tab: the rAF never fires on its own; `fire()` is the tab coming back. */
    const pauseFrames = () => {
      let frame: FrameRequestCallback | null = null;
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frame = cb; return 1; });
      return { fire: () => { const f = frame; frame = null; f?.(0); } };
    };
    const historyText = () => useMessageStore.getState().messages.map((m) => m.content).join('\n');

    it('#1 a refusal that is not the turn\'s (chain item over the cap) leaves the running turn alone', () => {
      runningTurn();
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('error', { code: 'CHAIN_MAX_EXCEEDED', message: 'Chain is full', turnUnaffected: true });
      });

      const s = useChatStore.getState();
      expect(s.isStreaming).toBe(true);
      expect(s.streamingSegments).toEqual([{ type: 'text', content: 'LIVE' }]);
      expect(s.lastResultError ?? null).toBeNull();
    });

    it('#2 an Esc a palette in the input already handled does not stop the turn', () => {
      runningTurn();
      renderHook(() => useStreaming());
      const input = document.createElement('textarea');
      document.body.appendChild(input);
      input.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.preventDefault(); });

      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

      expect(mockSocket.emit).not.toHaveBeenCalledWith('chat:abort');
      input.remove();
    });

    it('#2 an Esc a menu (document listener opened after the chat screen) handled does not stop the turn', () => {
      runningTurn();
      renderHook(() => useStreaming());
      const closeMenu = (e: KeyboardEvent) => { if (e.key === 'Escape') e.preventDefault(); };
      document.addEventListener('keydown', closeMenu);

      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      document.removeEventListener('keydown', closeMenu);
      expect(mockSocket.emit).not.toHaveBeenCalledWith('chat:abort');

      // Nothing handled it → it is a stop request.
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(mockSocket.emit).toHaveBeenCalledWith('chat:abort');
    });

    it('#17 Ctrl+C on text selected inside the input box copies instead of stopping (Firefox selection)', () => {
      runningTurn();
      renderHook(() => useStreaming());
      const input = document.createElement('textarea');
      input.value = 'copy me';
      document.body.appendChild(input);
      input.setSelectionRange(0, 4);
      // Firefox does not report an input's inner selection here.
      vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: true } as Selection);

      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));

      expect(mockSocket.emit).not.toHaveBeenCalledWith('chat:abort');
      input.remove();
      vi.restoreAllMocks();
    });

    it.each([
      ['Ctrl', { ctrlKey: true }],
      ['Cmd', { metaKey: true }],
    ])('#30 %s+C with CapsLock on (key "C") stops the turn like the lowercase key', (_label, mods) => {
      runningTurn();
      renderHook(() => useStreaming());
      vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: true } as Selection);

      const event = new KeyboardEvent('keydown', { key: 'C', ...mods, bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);

      expect(mockSocket.emit).toHaveBeenCalledWith('chat:abort');
      expect(event.defaultPrevented).toBe(true);
      vi.restoreAllMocks();
    });

    it('#30 Ctrl+C with CapsLock on still copies text selected inside the input box', () => {
      runningTurn();
      renderHook(() => useStreaming());
      const input = document.createElement('textarea');
      input.value = 'copy me';
      document.body.appendChild(input);
      input.setSelectionRange(0, 4);
      vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: true } as Selection);

      const event = new KeyboardEvent('keydown', { key: 'C', ctrlKey: true, bubbles: true, cancelable: true });
      input.dispatchEvent(event);

      expect(mockSocket.emit).not.toHaveBeenCalledWith('chat:abort');
      expect(event.defaultPrevented).toBe(false);
      input.remove();
      vi.restoreAllMocks();
    });

    it.each([
      ['the next turn', [{ event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'b2', content: 'NEW' } }], [{ type: 'text', content: 'NEW' }]],
      ['the live area', [], []],
    ])('#7 a replayed answer that already completed does not come back in %s', (_label, after, expected) => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      act(() => {
        mockSocket.trigger('stream:buffer-replay', {
          sessionId: 'session-1',
          events: [
            { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'b1', content: 'FINISHED ANSWER' } },
            { event: 'message:complete', data: { id: 'm1', sessionId: 'session-1', type: 'assistant', content: '', timestamp: '2026-10-26T00:00:00.000Z' } },
            ...after,
          ],
        });
      });

      const segments = useChatStore.getState().streamingSegments.map((s) => ({ type: s.type, content: (s as { content?: string }).content }));
      expect(segments).toEqual(expected);
    });

    it('#9 a turn another client opens while a stop waits for its copy settles the stopped turn, not a mix of both', async () => {
      vi.useFakeTimers();
      try {
        runningTurn('STOPPED-TAIL');
        renderHook(() => useStreaming());

        mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });
        // Another client (or a runner) sends during the server's finalize window.
        mockSocket.trigger('user:message', { sessionId: 'session-1', content: 'next question', timestamp: '2026-10-26T00:00:01.000Z' });
        mockSocket.trigger('message:chunk', { sessionId: 'session-1', messageId: 'b2', content: 'NEXT-TURN', done: false });
        await act(async () => {});
        vi.advanceTimersByTime(10_000);
        await act(async () => {});

        const messages = useMessageStore.getState().messages;
        expect(messages.map((m) => m.content)).toEqual(['STOPPED-TAIL', 'next question']);
        const s = useChatStore.getState();
        expect(s.isStreaming).toBe(true);
        expect(s.streamingSegments.map((seg) => (seg as { content?: string }).content)).toEqual(['NEXT-TURN']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('#9 text buffered when the stream is torn down (session switch, hidden tab) does not come back as segments', () => {
      const frames = pauseFrames();
      renderHook(() => useStreaming());

      mockSocket.trigger('message:chunk', { sessionId: 'session-1', messageId: 'b1', content: 'LEFT-SESSION', done: false });
      act(() => { useChatStore.getState().abortStreaming(); });
      act(() => { frames.fire(); });

      expect(useChatStore.getState().streamingSegments).toEqual([]);
    });

    it('#10 the reconnect give-up salvage includes the text a hidden tab still buffered', () => {
      vi.useFakeTimers();
      try {
        pauseFrames();
        runningTurn('SEEN');
        renderHook(() => useStreaming());

        mockSocket.trigger('message:chunk', { sessionId: 'session-1', messageId: 'msg-1', content: ' LAST-WORDS', done: false });
        mockSocket.trigger('connect');
        vi.advanceTimersByTime(10_000);

        expect(historyText()).toContain('LAST-WORDS');
      } finally {
        vi.useRealTimers();
      }
    });

    it('#11 #12 an inactive replay keeps the mid-turn steer and the tool\'s pictures', () => {
      const images = [{ url: '/api/images/shot.png', mimeType: 'image/png', name: 'shot.png' }];
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('stream:buffer-replay', {
          sessionId: 'session-1',
          events: [
            { event: 'message:chunk', data: { sessionId: 'session-1', messageId: 'b1', content: 'before' } },
            { event: 'user:steered', data: { content: 'look at the header too', timestamp: '2026-10-26T00:00:00.000Z' } },
            { event: 'tool:call', data: { id: 't1', name: 'Screenshot', input: {} } },
            { event: 'tool:result', data: { toolCallId: 't1', result: { success: true, output: '', images } } },
          ],
        });
      });

      const messages = useMessageStore.getState().messages;
      expect(messages.find((m) => m.type === 'user')?.content).toBe('look at the header too');
      expect(messages.find((m) => m.type === 'tool_use')?.toolResult?.images).toEqual(images);
    });

    it('#18 a user message / thinking chunk of the conversation just left does not land here', () => {
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('user:message', { sessionId: 'session-0', content: 'from the left one' });
        mockSocket.trigger('thinking:chunk', { sessionId: 'session-0', content: 'left one thinking' });
      });
      expect(useMessageStore.getState().messages).toEqual([]);
      expect(useChatStore.getState().isStreaming).toBe(false);

      act(() => {
        mockSocket.trigger('user:message', { sessionId: 'session-1', content: 'from the shown one' });
      });
      expect(useMessageStore.getState().messages.map((m) => m.content)).toEqual(['from the shown one']);
    });
  });

  describe('RU-03.1 v2 verify findings', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const send = () => useChatStore.getState().sendMessage('hi', { workingDirectory: '/p', sessionId: 'session-1', resume: true });

    it('new-1 a reconnect right after a send, then no stream:status for 10s, still ends the turn', () => {
      renderHook(() => useStreaming());

      act(() => {
        send();
        // Before the 1s waiting UI stamps the turn's start.
        mockSocket.trigger('connect');
        vi.advanceTimersByTime(10_000);
      });

      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it('new-1 a stop answered before the waiting UI stamps the turn still ends it when no copy comes', () => {
      renderHook(() => useStreaming());

      act(() => {
        send();
        mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });
        vi.advanceTimersByTime(10_000);
      });

      expect(useChatStore.getState().isStreaming).toBe(false);
    });

    it('new-1 the give-up armed for an unstamped send leaves alone the turn sent after that one was aborted', () => {
      renderHook(() => useStreaming());

      act(() => {
        send();
        mockSocket.trigger('connect');
        useChatStore.getState().abortStreaming();
        // The next turn: its waiting UI stamps it 1s later, and the reconnect it never had
        // sends no status for it either.
        send();
        vi.advanceTimersByTime(10_000);
      });

      expect(useChatStore.getState().isStreaming).toBe(true);
    });

    it('new-1 the stop watchdog armed for an unstamped send leaves alone the turn sent right after the stop', () => {
      renderHook(() => useStreaming());

      act(() => {
        send();
        mockSocket.trigger('stream:detached', { sessionId: 'session-1', reason: 'user-abort' });
        // Stop → send: the next turn opens while the stopped one still waits for its copy.
        send();
        vi.advanceTimersByTime(10_000);
      });

      expect(useChatStore.getState().isStreaming).toBe(true);
    });
  });

  // RU-03.1 v2 verify29 신규-A: the echo of a real compaction command is not a bubble —
  // history hides it behind the boundary the compaction writes, so the live view and the
  // mid-turn replay show only the compacting line. A codex new session's '/compact' is
  // plain text to the model: a bubble, and no compacting line.
  describe('the /compact echo follows the sender\'s judgment', () => {
    const existing = [
      { id: 'u1', type: 'user', content: 'hello', timestamp: '2026-12-10T00:00:00.000Z' },
      { id: 'a1', type: 'assistant', content: 'hi', timestamp: '2026-12-10T00:00:01.000Z' },
    ] as ReturnType<typeof useMessageStore.getState>['messages'];
    const userBubbles = () => useMessageStore.getState().messages.filter((m) => m.type === 'user').length;

    it.each(['claude', 'codex'] as const)('a %s conversation with messages: no bubble, compacting', (provider) => {
      useChatStore.setState({ currentSessionProvider: provider });
      useMessageStore.setState({ messages: existing });
      renderHook(() => useStreaming());

      mockSocket.trigger('user:message', { content: '/compact', sessionId: 'session-1' });

      expect(useMessageStore.getState().messages).toHaveLength(2);
      expect(useChatStore.getState().compactionPhase).toBe('running');
    });

    it('a codex new session: a bubble, no compacting', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });
      renderHook(() => useStreaming());

      mockSocket.trigger('user:message', { content: '/compact', sessionId: 'session-1' });

      expect(userBubbles()).toBe(1);
      expect(useChatStore.getState().compactionPhase).toBeNull();
    });

    it('a /compact with instructions stays a bubble', () => {
      useMessageStore.setState({ messages: existing });
      renderHook(() => useStreaming());

      mockSocket.trigger('user:message', { content: '/compact keep the API notes', sessionId: 'session-1' });

      expect(userBubbles()).toBe(2);
      expect(useChatStore.getState().compactionPhase).toBeNull();
    });

    it.each(['claude', 'codex'] as const)('a mid-turn replay of a %s compaction: no bubble, compacting', (provider) => {
      useMessageStore.setState({ messages: existing });
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        provider,
        events: [{ event: 'user:message', data: { content: '/compact', sessionId: 'session-1', timestamp: '2026-12-10T00:00:02.000Z' } }],
      });

      expect(useMessageStore.getState().messages).toHaveLength(2);
      expect(useChatStore.getState().compactionPhase).toBe('running');
    });

    it('a mid-turn replay of a codex new session\'s /compact: a bubble, no compacting', () => {
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        provider: 'codex',
        events: [{ event: 'user:message', data: { content: '/compact', sessionId: 'session-1', timestamp: '2026-12-10T00:00:02.000Z' } }],
      });

      expect(userBubbles()).toBe(1);
      expect(useChatStore.getState().compactionPhase).toBeNull();
    });

    // RU-03.1 v2 verify30 잔여: a reconnect replays the turn onto a list that keeps the echo's
    // own bubble — that bubble is not an earlier conversation.
    it('a reconnect replay of a codex new session\'s /compact does not count its own bubble', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });
      renderHook(() => useStreaming());
      const echo = { content: '/compact', sessionId: 'session-1', timestamp: '2026-12-10T00:00:02.000Z' };

      mockSocket.trigger('user:message', echo);
      useChatStore.getState().restoreStreaming('session-1');
      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        provider: 'codex',
        events: [{ event: 'user:message', data: echo }],
      });

      expect(userBubbles()).toBe(1);
      expect(useChatStore.getState().compactionPhase).toBeNull();
    });

    it('a reconnect replay still compacts when messages came before the echo', () => {
      useChatStore.setState({ currentSessionProvider: 'codex' });
      useMessageStore.setState({
        messages: [
          ...existing,
          { id: 'u2', type: 'user', content: '/compact', timestamp: '2026-12-10T00:00:02.000Z' },
        ] as ReturnType<typeof useMessageStore.getState>['messages'],
      });
      renderHook(() => useStreaming());
      useChatStore.getState().restoreStreaming('session-1');

      mockSocket.trigger('stream:buffer-replay', {
        sessionId: 'session-1',
        provider: 'codex',
        events: [{ event: 'user:message', data: { content: '/compact', sessionId: 'session-1', timestamp: '2026-12-10T00:00:02.000Z' } }],
      });

      expect(useChatStore.getState().compactionPhase).toBe('running');
    });
  });

  // RU-15.2 v2 verify24 신규-A: whose turn it is arrives with the turn's own start signal,
  // so the runner banner never reads it from a task summary taken before the turn.
  describe('the turn owner rides the turn-start signal', () => {
    beforeEach(() => {
      useChatStore.setState({ streamingRunnerTurn: undefined });
    });

    it("a watching tab keeps the runner mark of the turn user:message opens, and a person's mark too", () => {
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('user:message', { content: 're-ask', sessionId: 'session-1', runnerTurn: true });
      });
      expect(useChatStore.getState().isStreaming).toBe(true);
      expect(useChatStore.getState().streamingRunnerTurn).toBe(true);

      act(() => useChatStore.getState().completeStreaming());
      expect(useChatStore.getState().streamingRunnerTurn).toBeUndefined();

      act(() => {
        mockSocket.trigger('user:message', { content: 'mine', sessionId: 'session-1', runnerTurn: false });
      });
      expect(useChatStore.getState().streamingRunnerTurn).toBe(false);
    });

    it('a join learns the open turn is the runner\'s from stream:status, before any task summary', () => {
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1', runnerTurn: true });
      });
      expect(useChatStore.getState().streamingRunnerTurn).toBe(true);

      act(() => {
        mockSocket.trigger('stream:status', { active: false, sessionId: 'session-1' });
      });
      expect(useChatStore.getState().isStreaming).toBe(false);
      expect(useChatStore.getState().streamingRunnerTurn).toBeUndefined();
    });

    it('an older server that does not say leaves the mark unset', () => {
      renderHook(() => useStreaming());

      act(() => {
        mockSocket.trigger('user:message', { content: 'hi', sessionId: 'session-1' });
      });
      expect(useChatStore.getState().streamingRunnerTurn).toBeUndefined();
    });
  });

  // RU-01.2.1 v2 verify53 (#58): "Default" is named by what Default turns run. The picked turn
  // still running when the person goes back to Default used to put its model back on Default.
  describe('#58 reports of a turn on a picked model do not name "Default"', () => {
    const usage = (model: string) => ({ inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, totalCostUSD: 0.01, contextWindow: 200000, model });
    beforeEach(() => {
      useChatStore.setState({ activeModel: null, contextUsage: null, streamingTurnModelPicked: undefined });
    });

    it('the picked turn still running when Default is chosen does not bring its model back', async () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ selectedModel: 'claude-opus-4', modelTouched: true });
      act(() => mockSocket.trigger('user:message', { content: 'go', sessionId: 'session-1', modelPicked: true }));
      act(() => useChatStore.getState().setSelectedModel(''));
      await act(async () => {
        mockSocket.trigger('message:complete', { id: 'm-1', sessionId: 'session-1', role: 'assistant', content: 'done', timestamp: new Date(), usage: usage('claude-opus-4') });
      });
      act(() => mockSocket.trigger('context:usage', usage('claude-opus-4')));
      act(() => mockSocket.trigger('stream:complete-messages', { sessionId: 'session-1', messages: [], usage: usage('claude-opus-4') }));
      expect(useChatStore.getState().activeModel).toBeNull();
      // The usage tooltip still says what that turn ran on.
      expect(useChatStore.getState().contextUsage?.model).toBe('claude-opus-4');
    });

    it('a picked turn joined mid-flight (stream:status names its pick) counts as picked', () => {
      renderHook(() => useStreaming());
      act(() => mockSocket.trigger('stream:status', { active: true, sessionId: 'session-1', claudeModel: 'claude-opus-4' }));
      expect(useChatStore.getState().selectedModel).toBe('claude-opus-4');
      act(() => useChatStore.getState().setSelectedModel(''));
      act(() => mockSocket.trigger('context:usage', usage('claude-opus-4')));
      expect(useChatStore.getState().activeModel).toBeNull();
    });

    it('a turn sent at Default still names Default by what it ran', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ selectedModel: '', modelTouched: true });
      act(() => mockSocket.trigger('user:message', { content: 'go', sessionId: 'session-1', modelPicked: false }));
      act(() => mockSocket.trigger('context:usage', usage('claude-sonnet-4')));
      expect(useChatStore.getState().activeModel).toBe('claude-sonnet-4');
    });

    it('with a model picked, the report of its turn is taken as before', () => {
      renderHook(() => useStreaming());
      useChatStore.setState({ selectedModel: 'claude-opus-4', modelTouched: true });
      act(() => mockSocket.trigger('user:message', { content: 'go', sessionId: 'session-1', modelPicked: true }));
      act(() => mockSocket.trigger('context:usage', usage('claude-opus-4')));
      expect(useChatStore.getState().activeModel).toBe('claude-opus-4');
    });
  });
});
