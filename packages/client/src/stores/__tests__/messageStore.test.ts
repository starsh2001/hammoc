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
      isLoading: false,
      error: null,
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
});
