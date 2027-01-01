/**
 * Message Store Tests
 * [Source: Story 3.5 - Task 5]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useMessageStore } from '../messageStore';

describe('useMessageStore', () => {
  beforeEach(() => {
    // Reset store state
    useMessageStore.setState({
      messages: [],
      currentProjectSlug: null,
      currentSessionId: null,
      loadState: null,
      isLoading: false,
      error: null,
      historyProgress: 0,
    });
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  const mockMessages = [
    {
      id: 'msg-1',
      type: 'user' as const,
      content: 'Hello',
      timestamp: '2026-01-15T10:00:00Z',
    },
    {
      id: 'msg-2',
      type: 'assistant' as const,
      content: 'Hi! How can I help?',
      timestamp: '2026-01-15T10:00:05Z',
    },
  ];

  describe('initial state', () => {
    it('should have correct initial state', () => {
      const state = useMessageStore.getState();
      expect(state.messages).toEqual([]);
      expect(state.currentProjectSlug).toBeNull();
      expect(state.currentSessionId).toBeNull();
      expect(state.isLoading).toBe(false);
      expect(state.error).toBeNull();
    });
  });

  describe('addMessages', () => {
    it('should append new messages to existing messages', () => {
      useMessageStore.setState({ messages: mockMessages });

      const newMessages = [
        {
          id: 'msg-3',
          type: 'assistant' as const,
          content: 'New response',
          timestamp: '2026-01-15T10:01:00Z',
        },
      ];

      useMessageStore.getState().addMessages(newMessages);

      const state = useMessageStore.getState();
      expect(state.messages).toHaveLength(3);
      expect(state.messages[2]).toEqual(newMessages[0]);
    });

    it('should not modify state when empty array is passed', () => {
      useMessageStore.setState({ messages: mockMessages });

      useMessageStore.getState().addMessages([]);

      expect(useMessageStore.getState().messages).toEqual(mockMessages);
    });

    it('should work with empty initial messages', () => {
      const newMessages = [
        {
          id: 'msg-1',
          type: 'assistant' as const,
          content: 'Hello',
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      useMessageStore.getState().addMessages(newMessages);

      expect(useMessageStore.getState().messages).toEqual(newMessages);
    });

    // TC-D1: Duplicate ID messages are not added
    it('should not add messages with duplicate IDs', () => {
      useMessageStore.setState({ messages: mockMessages });

      const duplicateMessages = [
        {
          id: 'msg-1', // same ID as existing
          type: 'user' as const,
          content: 'Different content',
          timestamp: '2026-01-15T10:02:00Z',
        },
      ];

      useMessageStore.getState().addMessages(duplicateMessages);

      const state = useMessageStore.getState();
      expect(state.messages).toHaveLength(2);
      expect(state.messages[0].content).toBe('Hello'); // original preserved
    });

    // TC-D2: Messages with different IDs are added normally
    it('should add messages with different IDs', () => {
      useMessageStore.setState({ messages: mockMessages });

      const newMessages = [
        {
          id: 'msg-new',
          type: 'assistant' as const,
          content: 'Brand new message',
          timestamp: '2026-01-15T10:02:00Z',
        },
      ];

      useMessageStore.getState().addMessages(newMessages);

      expect(useMessageStore.getState().messages).toHaveLength(3);
    });

    // TC-D3: Optimistic ID and server ID are different — both added (ID-based only)
    it('should add server message even if content matches optimistic (different IDs)', () => {
      useMessageStore.setState({
        messages: [
          {
            id: 'optimistic-abc',
            type: 'user' as const,
            content: 'Hello',
            timestamp: '2026-01-15T10:00:00Z',
          },
        ],
      });

      const serverMessages = [
        {
          id: 'server-uuid-123',
          type: 'user' as const,
          content: 'Hello',
          timestamp: '2026-01-15T10:00:00Z',
        },
      ];

      useMessageStore.getState().addMessages(serverMessages);

      // Both exist because IDs are different (no content-based dedup)
      expect(useMessageStore.getState().messages).toHaveLength(2);
    });
  });

  describe('addUserMessage - multiple messages', () => {
    it('should add multiple user messages in succession', () => {
      vi.spyOn(crypto, 'randomUUID')
        .mockReturnValueOnce('uuid-1' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-2' as `${string}-${string}-${string}-${string}-${string}`);

      useMessageStore.getState().addUserMessage('Hello');
      useMessageStore.getState().addUserMessage('World');

      const messages = useMessageStore.getState().messages;
      expect(messages).toHaveLength(2);
      expect(messages[0].content).toBe('Hello');
      expect(messages[1].content).toBe('World');
    });

    it('should allow same content to be added multiple times', () => {
      vi.spyOn(crypto, 'randomUUID')
        .mockReturnValueOnce('uuid-1' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-2' as `${string}-${string}-${string}-${string}-${string}`);

      useMessageStore.getState().addUserMessage('Hello');
      useMessageStore.getState().addUserMessage('Hello');

      const messages = useMessageStore.getState().messages;
      expect(messages).toHaveLength(2);
      expect(messages[0].id).toBe('user-uuid-1');
      expect(messages[1].id).toBe('user-uuid-2');
    });

    it('should generate unique IDs for each message', () => {
      vi.spyOn(crypto, 'randomUUID')
        .mockReturnValueOnce('uuid-1' as `${string}-${string}-${string}-${string}-${string}`)
        .mockReturnValueOnce('uuid-2' as `${string}-${string}-${string}-${string}-${string}`);

      useMessageStore.getState().addUserMessage('First');
      useMessageStore.getState().addUserMessage('Second');

      const messages = useMessageStore.getState().messages;
      expect(messages[0].id).not.toBe(messages[1].id);
    });
  });

  describe('addUserMessage - basic', () => {
    it('should add user message with UUID-based ID', () => {
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid' as `${string}-${string}-${string}-${string}-${string}`);

      useMessageStore.getState().addUserMessage('Test message');

      const messages = useMessageStore.getState().messages;
      expect(messages).toHaveLength(1);
      expect(messages[0].id).toBe('user-test-uuid');
      expect(messages[0].type).toBe('user');
      expect(messages[0].content).toBe('Test message');
    });

    it('should trim content in user message', () => {
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid' as `${string}-${string}-${string}-${string}-${string}`);

      useMessageStore.getState().addUserMessage('  Hello world  ');

      const messages = useMessageStore.getState().messages;
      expect(messages[0].content).toBe('Hello world');
    });

    it('should include images when provided', () => {
      vi.spyOn(crypto, 'randomUUID').mockReturnValue('test-uuid' as `${string}-${string}-${string}-${string}-${string}`);
      const images = [{ mimeType: 'image/png', data: 'base64', name: 'img.png' }];

      useMessageStore.getState().addUserMessage('With image', images);

      const messages = useMessageStore.getState().messages;
      expect(messages[0].images).toEqual(images);
    });
  });

  describe('setMessages — no-op check (Story 57.2 AC 4)', () => {
    const toolCall = {
      id: 'tool-1',
      type: 'tool_use' as const,
      content: '',
      timestamp: '2026-10-03T00:00:00.000Z',
      toolName: 'Bash',
    };

    it('replaces a message whose id is unchanged but whose content changed (late-merged tool result)', () => {
      useMessageStore.getState().setMessages([toolCall]);
      // Same id, same length — only the merged tool output differs. The old
      // "length + every id equal → skip" check dropped this update.
      useMessageStore.getState().setMessages([{ ...toolCall, toolResult: { success: true, output: 'done' } }]);
      expect(useMessageStore.getState().messages[0].toolResult).toEqual({ success: true, output: 'done' });
    });

    it('still skips a wire-equal replacement (keeps the current array reference)', () => {
      useMessageStore.getState().setMessages([toolCall]);
      const before = useMessageStore.getState().messages;
      useMessageStore.getState().setMessages([JSON.parse(JSON.stringify(toolCall))]);
      expect(useMessageStore.getState().messages).toBe(before);
    });
  });

  describe('clearMessages', () => {
    it('should clear messages and reset state', () => {
      useMessageStore.setState({
        messages: mockMessages,
        currentProjectSlug: 'my-project',
        currentSessionId: 'session-123',
        error: 'network',
      });

      useMessageStore.getState().clearMessages();

      expect(useMessageStore.getState().messages).toEqual([]);
      expect(useMessageStore.getState().currentProjectSlug).toBeNull();
      expect(useMessageStore.getState().currentSessionId).toBeNull();
      expect(useMessageStore.getState().error).toBeNull();
    });
  });

  describe('setLoadError', () => {
    it('should set the error and clear loading for the current session', () => {
      useMessageStore.setState({ currentSessionId: 'session-123', isLoading: true });

      useMessageStore.getState().setLoadError('session-123', 'timeout');

      const state = useMessageStore.getState();
      expect(state.error).toBe('timeout');
      expect(state.isLoading).toBe(false);
    });

    it('should ignore a stale call for a session that is no longer current', () => {
      useMessageStore.setState({ currentSessionId: 'session-456', isLoading: true });

      useMessageStore.getState().setLoadError('session-123', 'timeout');

      const state = useMessageStore.getState();
      expect(state.error).toBeNull();
      expect(state.isLoading).toBe(true);
    });

    it('should be cleared by setMessages (late-arriving history recovers the view)', () => {
      useMessageStore.setState({ currentSessionId: 'session-123', isLoading: true });
      useMessageStore.getState().setLoadError('session-123', 'server');

      useMessageStore.getState().setMessages(mockMessages);

      const state = useMessageStore.getState();
      expect(state.error).toBeNull();
      expect(state.messages).toEqual(mockMessages);
    });
  });

  // Story 66.4 (SM decision 5): the five states and the two values derived from them.
  describe('history load state (Story 66.4)', () => {
    const SID = 'session-66-4';
    const open = (created = false) => useMessageStore.getState().openSession('proj', SID, created);
    const turnPrompt = { id: 'user-live', type: 'user' as const, content: 'running prompt', timestamp: '2026-12-31T00:00:09Z' };

    it('opens unknown (the skeleton), or empty for an id this tab just made', () => {
      open();
      expect(useMessageStore.getState()).toMatchObject({ loadState: 'unknown', isLoading: true, error: null, messages: [] });

      open(true);
      expect(useMessageStore.getState()).toMatchObject({ loadState: 'empty', isLoading: false, error: null });
    });

    it('asking moves unknown to loading only — a shown or failed conversation stays as it is', () => {
      open();
      useMessageStore.getState().markHistoryLoading(SID);
      expect(useMessageStore.getState().loadState).toBe('loading');

      useMessageStore.getState().setMessages(mockMessages);
      useMessageStore.getState().markHistoryLoading(SID);
      expect(useMessageStore.getState().loadState).toBe('loaded');

      open();
      useMessageStore.getState().setLoadError(SID, 'timeout');
      useMessageStore.getState().markHistoryLoading(SID);
      expect(useMessageStore.getState()).toMatchObject({ loadState: 'failed', error: 'timeout' });
    });

    it('a failure is ignored once the history is shown (loaded or empty)', () => {
      open();
      useMessageStore.getState().receiveHistory([]);
      useMessageStore.getState().setLoadError(SID, 'server');
      expect(useMessageStore.getState()).toMatchObject({ loadState: 'empty', error: null, isLoading: false });

      useMessageStore.getState().receiveHistory(mockMessages);
      useMessageStore.getState().setLoadError(SID, 'timeout');
      expect(useMessageStore.getState()).toMatchObject({ loadState: 'loaded', error: null });
    });

    it('a retry goes back to loading; the history after it recovers the view', () => {
      open();
      useMessageStore.getState().setLoadError(SID, 'timeout');
      useMessageStore.getState().retryHistoryLoad(SID);
      expect(useMessageStore.getState()).toMatchObject({ loadState: 'loading', isLoading: true, error: null });

      useMessageStore.getState().receiveHistory(mockMessages);
      expect(useMessageStore.getState()).toMatchObject({ loadState: 'loaded', isLoading: false, error: null, messages: mockMessages });
    });

    it('a history before the first one is placed goes in front of the running turn\'s entries', () => {
      open();
      useMessageStore.getState().addMessages([turnPrompt]);

      useMessageStore.getState().receiveHistory(mockMessages, { windowStart: 4, prefix: null });

      const state = useMessageStore.getState();
      expect(state.messages.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'user-live']);
      expect(state).toMatchObject({ loadState: 'loaded', windowStart: 4 });
    });

    it('the same goes after a timeout — the failed screen held the running turn\'s entries', () => {
      open();
      useMessageStore.getState().addMessages([turnPrompt]);
      useMessageStore.getState().setLoadError(SID, 'timeout');

      useMessageStore.getState().receiveHistory([]);

      expect(useMessageStore.getState()).toMatchObject({ loadState: 'empty', error: null, messages: [turnPrompt] });
    });

    // QA REL-001: a re-join while a turn runs, on a screen that already shows the conversation —
    // the history follows the replay, cut at the turn's start.
    it('a shown list takes a history that follows a running turn\'s replay in front of the entries newer than it', () => {
      open();
      useMessageStore.getState().receiveHistory(mockMessages);
      // A turn that ended while the screen was away (its bubble, now in the history) and the running one.
      const endedTurnBubble = { id: 'user-away', type: 'user' as const, content: 'asked before', timestamp: '2026-01-15T10:00:10Z' };
      useMessageStore.getState().addMessages([endedTurnBubble, turnPrompt]);
      const historyNow = [
        ...mockMessages,
        { id: 'msg-3', type: 'user' as const, content: 'asked before', timestamp: '2026-01-15T10:00:10Z' },
        { id: 'msg-4', type: 'assistant' as const, content: 'answered', timestamp: '2026-01-15T10:00:20Z' },
      ];

      useMessageStore.getState().receiveHistory(historyNow, undefined, true);

      expect(useMessageStore.getState().messages.map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-3', 'msg-4', 'user-live']);
      expect(useMessageStore.getState().loadState).toBe('loaded');
    });

    it('an empty one keeps the running turn\'s entries — a new conversation\'s first turn', () => {
      open(true);
      useMessageStore.getState().addMessages([turnPrompt]);

      useMessageStore.getState().receiveHistory([], undefined, true);

      expect(useMessageStore.getState()).toMatchObject({ loadState: 'empty', messages: [turnPrompt] });
    });

    it('a settled list is replaced by the next history (a re-join), and a turn end settles by its size', () => {
      open();
      useMessageStore.getState().receiveHistory(mockMessages);
      useMessageStore.getState().addMessages([turnPrompt]);

      useMessageStore.getState().receiveHistory(mockMessages);
      expect(useMessageStore.getState().messages).toEqual(mockMessages);

      useMessageStore.getState().setMessages([]);
      expect(useMessageStore.getState().loadState).toBe('empty');
    });

    it('a wire-equal history still settles a state that was waiting for it', () => {
      open();
      useMessageStore.getState().receiveHistory(mockMessages);
      useMessageStore.getState().setLoadError(SID, 'timeout'); // ignored — settled
      useMessageStore.setState({ loadState: 'loading', isLoading: true });

      useMessageStore.getState().setMessages([...mockMessages]);

      expect(useMessageStore.getState()).toMatchObject({ loadState: 'loaded', isLoading: false });
    });

    it('read-progress notices count for the open conversation; opening another resets them', () => {
      open();
      useMessageStore.getState().noteHistoryProgress(SID);
      useMessageStore.getState().noteHistoryProgress('other');
      useMessageStore.getState().noteHistoryProgress(SID);
      expect(useMessageStore.getState().historyProgress).toBe(2);

      open();
      expect(useMessageStore.getState().historyProgress).toBe(0);
    });

    it('clearing leaves no conversation: not loading, no error', () => {
      open();
      useMessageStore.getState().clearMessages();
      expect(useMessageStore.getState()).toMatchObject({ loadState: null, isLoading: false, error: null, currentSessionId: null });
    });
  });
});
