import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionBufferManager } from '../sessionBufferManager.js';
import type { HistoryMessage } from '@hammoc/shared';

// Mock dependencies
vi.mock('../historyParser.js', () => ({
  parseJSONLFile: vi.fn(),
  transformToHistoryMessages: vi.fn(),
  judgeModelSwitch1M: vi.fn(),
}));
vi.mock('../sessionService.js', () => ({
  sessionService: {
    getSessionFilePath: vi.fn(),
    // Story 41.3: reloadFromJSONL routes by provider first — default claude world
    getSessionProvider: vi.fn().mockResolvedValue('claude'),
    getSessionMessages: vi.fn(),
  },
}));
vi.mock('../../utils/messageTree.js', () => ({
  buildRawMessageTree: vi.fn(),
  getActiveRawBranch: vi.fn(),
  getDefaultRawBranchSelections: vi.fn(),
  // In-place tree repair (no return value consumed) — real behavior is covered
  // by messageTree.test.ts; the buffer tests only need the export to exist.
  repairPostCompactParenting: vi.fn(),
  strandedPostCompactUuids: vi.fn(() => new Set()),
}));

import { parseJSONLFile, transformToHistoryMessages, judgeModelSwitch1M } from '../historyParser.js';
import { sessionService } from '../sessionService.js';
import { buildRawMessageTree, getActiveRawBranch, getDefaultRawBranchSelections } from '../../utils/messageTree.js';

const mockParseJSONLFile = vi.mocked(parseJSONLFile);
const mockTransformToHistoryMessages = vi.mocked(transformToHistoryMessages);
const mockGetSessionFilePath = vi.mocked(sessionService.getSessionFilePath);
const mockBuildRawMessageTree = vi.mocked(buildRawMessageTree);
const mockGetActiveRawBranch = vi.mocked(getActiveRawBranch);
const mockGetDefaultRawBranchSelections = vi.mocked(getDefaultRawBranchSelections);

function makeMsg(id: string, type: 'user' | 'assistant' = 'assistant'): HistoryMessage {
  return { id, type, content: `msg-${id}`, timestamp: new Date().toISOString() };
}

describe('SessionBufferManager', () => {
  let manager: SessionBufferManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new SessionBufferManager();
  });

  describe('create()', () => {
    it('should create a new buffer', () => {
      const buffer = manager.create('s1');
      // Story 66.4: made empty — nothing read has placed its messages yet.
      expect(buffer).toEqual({ sessionId: 's1', messages: [], streaming: false, socketRecords: new Map(), unread: true });
      expect(manager.size).toBe(1);
    });

    it('should reuse existing buffer', () => {
      const b1 = manager.create('s1');
      b1.messages.push(makeMsg('1'));
      const b2 = manager.create('s1');
      expect(b2).toBe(b1);
      expect(b2.messages).toHaveLength(1);
    });
  });

  describe('get()', () => {
    it('should return undefined for nonexistent session', () => {
      expect(manager.get('nonexistent')).toBeUndefined();
    });

    it('should return existing buffer', () => {
      manager.create('s1');
      expect(manager.get('s1')).toBeDefined();
      expect(manager.get('s1')!.sessionId).toBe('s1');
    });
  });

  describe('setMessages()', () => {
    it('should set messages on existing buffer', () => {
      manager.create('s1');
      const msgs = [makeMsg('1'), makeMsg('2')];
      manager.setMessages('s1', msgs);
      expect(manager.get('s1')!.messages).toEqual(msgs);
    });

    it('should no-op for nonexistent session', () => {
      manager.setMessages('nonexistent', [makeMsg('1')]);
      expect(manager.get('nonexistent')).toBeUndefined();
    });
  });

  describe('addMessage()', () => {
    it('should append message to existing buffer', () => {
      manager.create('s1');
      manager.addMessage('s1', makeMsg('1'));
      manager.addMessage('s1', makeMsg('2'));
      expect(manager.get('s1')!.messages).toHaveLength(2);
    });

    it('should no-op for nonexistent session', () => {
      manager.addMessage('nonexistent', makeMsg('1'));
      expect(manager.size).toBe(0);
    });
  });

  describe('setStreaming()', () => {
    it('should update streaming state', () => {
      manager.create('s1');
      expect(manager.get('s1')!.streaming).toBe(false);
      manager.setStreaming('s1', true);
      expect(manager.get('s1')!.streaming).toBe(true);
      manager.setStreaming('s1', false);
      expect(manager.get('s1')!.streaming).toBe(false);
    });
  });

  describe('rekey()', () => {
    it('should re-key buffer from old to new id', () => {
      manager.create('old-id');
      manager.setMessages('old-id', [makeMsg('1')]);
      manager.rekey('old-id', 'new-id');
      expect(manager.get('old-id')).toBeUndefined();
      expect(manager.get('new-id')).toBeDefined();
      expect(manager.get('new-id')!.sessionId).toBe('new-id');
      expect(manager.get('new-id')!.messages).toHaveLength(1);
    });

    it('should no-op for nonexistent old id', () => {
      manager.rekey('nonexistent', 'new-id');
      expect(manager.size).toBe(0);
    });
  });

  describe('Story 57.2 — canonical editions', () => {
    it('stamps a new edition per distinct array and reuses it for the same array', () => {
      manager.create('s1');
      const first = [makeMsg('1')];
      const e1 = manager.stampSend('s1', first, ['sockA']);
      expect(e1).toEqual(expect.any(Number));
      // Same array to another socket (a later join of an unchanged buffer) → same edition.
      expect(manager.stampSend('s1', first, ['sockB'])).toBe(e1);
      expect(manager.socketEdition('s1', 'sockA')).toBe(e1);
      expect(manager.socketEdition('s1', 'sockB')).toBe(e1);
      // A new array — even with equal content — is a new edition and the new last send.
      const second = [makeMsg('1')];
      const e2 = manager.stampSend('s1', second, ['sockA']);
      expect(e2).toBeGreaterThan(e1!);
      expect(manager.lastSent('s1')).toEqual({ edition: e2, messages: second });
      expect(manager.lastSent('s1')!.messages).toBe(second);
      expect(manager.socketEdition('s1', 'sockA')).toBe(e2);
      expect(manager.socketEdition('s1', 'sockB')).toBe(e1);
    });

    it('never reuses an edition across a destroyed-and-recreated buffer', () => {
      manager.create('s1');
      const e1 = manager.stampSend('s1', [makeMsg('1')], ['sockA']);
      manager.destroy('s1');
      manager.create('s1');
      expect(manager.socketEdition('s1', 'sockA')).toBeUndefined();
      expect(manager.lastSent('s1')).toBeUndefined();
      expect(manager.stampSend('s1', [makeMsg('1')], ['sockA'])).toBeGreaterThan(e1!);
    });

    it('returns no edition without a buffer', () => {
      expect(manager.stampSend('none', [], ['sockA'])).toBeUndefined();
      expect(manager.lastSent('none')).toBeUndefined();
    });

    it('forgetSocket drops only that socket record', () => {
      manager.create('s1');
      const e = manager.stampSend('s1', [], ['sockA', 'sockB']);
      manager.forgetSocket('s1', 'sockA');
      expect(manager.socketEdition('s1', 'sockA')).toBeUndefined();
      expect(manager.socketEdition('s1', 'sockB')).toBe(e);
    });

    it('rekey carries the last send and the socket records with the buffer', () => {
      manager.create('old-id');
      const msgs = [makeMsg('1')];
      const e = manager.stampSend('old-id', msgs, ['sockA']);
      manager.rekey('old-id', 'new-id');
      expect(manager.lastSent('new-id')).toEqual({ edition: e, messages: msgs });
      expect(manager.socketEdition('new-id', 'sockA')).toBe(e);
    });
  });

  describe('Story 57.3 — socket records carry the edition array', () => {
    it('a buffer send records the sent array by reference (no copy)', () => {
      manager.create('s1');
      const msgs = [makeMsg('1'), makeMsg('2')];
      const e = manager.stampSend('s1', msgs, ['sockA']);
      const record = manager.socketRecord('s1', 'sockA')!;
      expect(record.edition).toBe(e);
      expect(record.messages).toBe(msgs);
    });

    it('stampSocketSend mints a fresh edition for one socket and leaves the last send alone', () => {
      manager.create('s1');
      const canonical = [makeMsg('1')];
      const e1 = manager.stampSend('s1', canonical, ['sockA', 'sockB']);
      const branch = [makeMsg('b')];
      const e2 = manager.stampSocketSend('s1', 'sockA', branch);
      expect(e2).toBeGreaterThan(e1!);
      expect(manager.socketRecord('s1', 'sockA')).toEqual({ edition: e2, messages: branch });
      expect(manager.socketRecord('s1', 'sockA')!.messages).toBe(branch);
      expect(manager.socketEdition('s1', 'sockB')).toBe(e1);
      expect(manager.lastSent('s1')).toEqual({ edition: e1, messages: canonical });
    });

    it('stampSocketSend without a buffer records nothing', () => {
      expect(manager.stampSocketSend('none', 'sockA', [])).toBeUndefined();
      expect(manager.socketRecord('none', 'sockA')).toBeUndefined();
    });
  });

  describe('destroy()', () => {
    it('should remove buffer', () => {
      manager.create('s1');
      expect(manager.size).toBe(1);
      manager.destroy('s1');
      expect(manager.size).toBe(0);
      expect(manager.get('s1')).toBeUndefined();
    });

    it('should no-op for nonexistent session', () => {
      manager.destroy('nonexistent');
      expect(manager.size).toBe(0);
    });
  });

  describe('reloadFromJSONL()', () => {
    it('routes codex sessions to provider-routed getSessionMessages (Story 41.3 — no Claude JSONL parse)', async () => {
      manager.create('codex-1');
      const codexHistory = [makeMsg('u1', 'user'), makeMsg('a1')];
      vi.mocked(sessionService.getSessionProvider).mockResolvedValueOnce('codex');
      vi.mocked(sessionService.getSessionMessages).mockResolvedValueOnce({
        messages: codexHistory,
        pagination: { total: 2, limit: 100000, offset: 0, hasMore: false },
        lastAgentCommand: null,
        branchPoints: {},
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      const result = await manager.reloadFromJSONL('codex-1', 'test-project');

      expect(result).toEqual(codexHistory);
      expect(manager.get('codex-1')!.messages).toEqual(codexHistory);
      expect(mockParseJSONLFile).not.toHaveBeenCalled(); // no Claude JSONL touch
    });

    it('should parse JSONL and set messages', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: '1', type: 'user' }];
      const historyMessages = [makeMsg('1', 'user'), makeMsg('2')];

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [{ message: rawMessages[0], children: [] }], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockGetActiveRawBranch.mockReturnValue({ messages: rawMessages, branchPoints: {} } as any);
      mockTransformToHistoryMessages.mockReturnValue(historyMessages);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      expect(mockGetSessionFilePath).toHaveBeenCalledWith('test-project', 's1');
      // RU-01.1.2 v2 verify13 신규-B: a reloaded model-switch notice carries the server's 1M judgment
      // for this session's engine, made before the messages are handed out.
      expect(vi.mocked(judgeModelSwitch1M)).toHaveBeenCalledWith(historyMessages, 'test-project', 's1');
      expect(result).toEqual(historyMessages);
      expect(manager.get('s1')!.messages).toEqual(historyMessages);
    });

    it('should return empty array for empty JSONL', async () => {
      manager.create('s1');
      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      mockParseJSONLFile.mockResolvedValue([]);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      expect(result).toEqual([]);
      expect(manager.get('s1')!.messages).toEqual([]);
    });

    it('should merge custom branchSelections with defaults', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: '1', type: 'user' }];
      const historyMessages = [makeMsg('1', 'user')];

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [{ message: rawMessages[0], children: [] }], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({ key1: 0, key2: 1 });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockGetActiveRawBranch.mockReturnValue({ messages: rawMessages, branchPoints: {} } as any);
      mockTransformToHistoryMessages.mockReturnValue(historyMessages);

      await manager.reloadFromJSONL('s1', 'test-project', { key1: 2 });

      // Should merge: defaults { key1: 0, key2: 1 } + override { key1: 2 } = { key1: 2, key2: 1 }
      expect(mockGetActiveRawBranch).toHaveBeenCalledWith(
        expect.anything(),
        { key1: 2, key2: 1 },
      );
    });

    it('should NOT update buffer messages when custom branchSelections is provided', async () => {
      manager.create('s1');
      const originalMessages = [makeMsg('original')];
      manager.setMessages('s1', originalMessages);

      const rawMessages = [{ uuid: '1', type: 'user' }];
      const viewerMessages = [makeMsg('viewer')];

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [{ message: rawMessages[0], children: [] }], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockGetActiveRawBranch.mockReturnValue({ messages: rawMessages, branchPoints: {} } as any);
      mockTransformToHistoryMessages.mockReturnValue(viewerMessages);

      const result = await manager.reloadFromJSONL('s1', 'test-project', {});

      // Should return viewer messages but NOT update the buffer
      expect(result).toEqual(viewerMessages);
      expect(manager.get('s1')!.messages).toEqual(originalMessages);
    });

    it('should update buffer messages when no branchSelections is provided', async () => {
      manager.create('s1');
      manager.setMessages('s1', [makeMsg('old')]);

      const rawMessages = [{ uuid: '1', type: 'user' }];
      const newMessages = [makeMsg('new')];

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [{ message: rawMessages[0], children: [] }], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockGetActiveRawBranch.mockReturnValue({ messages: rawMessages, branchPoints: {} } as any);
      mockTransformToHistoryMessages.mockReturnValue(newMessages);

      await manager.reloadFromJSONL('s1', 'test-project');

      expect(manager.get('s1')!.messages).toEqual(newMessages);
    });

    it('should attach branchInfo to messages matching branchPoints', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: 'u1', type: 'user' }, { uuid: 'u2', type: 'user' }];
      const msg1 = makeMsg('u1', 'user');
      const msg2 = makeMsg('a1');
      const msg3 = makeMsg('u2', 'user');
      const historyMessages = [msg1, msg2, msg3];

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      mockGetActiveRawBranch.mockReturnValue({
        messages: rawMessages,
        branchPoints: {
          u1: { total: 3, current: 1, selectionKey: 'u1' },
          u2: { total: 2, current: 0, selectionKey: 'parent-uuid' },
        },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      mockTransformToHistoryMessages.mockReturnValue(historyMessages);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      expect(result[0].branchInfo).toEqual({ total: 3, current: 1, selectionKey: 'u1' });
      expect(result[1].branchInfo).toBeUndefined();
      expect(result[2].branchInfo).toEqual({ total: 2, current: 0, selectionKey: 'parent-uuid' });
    });

    it('should attach ROOT_BRANCH_KEY branchInfo to the first visible user message when no compact divider exists', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: 'r1', type: 'user' }];
      const msg1 = makeMsg('r1', 'user');
      const msg2 = makeMsg('a1');
      const historyMessages = [msg1, msg2];

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      mockGetActiveRawBranch.mockReturnValue({
        messages: rawMessages,
        branchPoints: {
          __root__: { total: 2, current: 1, selectionKey: '__root__' },
        },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      mockTransformToHistoryMessages.mockReturnValue(historyMessages);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      expect(result[0].branchInfo).toEqual({ total: 2, current: 1, selectionKey: '__root__' });
      expect(result[1].branchInfo).toBeUndefined();
    });

    it('should attach ROOT_BRANCH_KEY branchInfo to the compact divider, not the hidden summary echo that sorts first', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: 'b1', type: 'system' }];
      // The SDK stamps the summary echo 1-2ms BEFORE the boundary; with no
      // parent link to the boundary the hidden echo sorts to messages[0]
      // (the linked real shape is covered by the verify32 신규-A tests below).
      const boundary: HistoryMessage = {
        id: 'b1', type: 'system', subtype: 'compact_boundary',
        content: 'Conversation compacted', timestamp: '2026-07-10T13:32:20.736Z',
      };
      const summaryEcho: HistoryMessage = {
        id: 'sum1', type: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context.',
        timestamp: '2026-07-10T13:32:20.735Z',
      };
      const reply: HistoryMessage = {
        id: 'a1', type: 'assistant', content: 'hello', timestamp: '2026-07-10T13:32:28.000Z',
      };

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      mockGetActiveRawBranch.mockReturnValue({
        messages: rawMessages,
        branchPoints: {
          __root__: { total: 2, current: 1, selectionKey: '__root__' },
        },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      // Tree order: boundary first — reloadFromJSONL re-sorts by timestamp
      mockTransformToHistoryMessages.mockReturnValue([boundary, summaryEcho, reply]);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      // Chronological sort puts the unlinked hidden echo first…
      expect(result[0].id).toBe('sum1');
      // …but the branch info must land on the rendered divider, not the echo.
      expect(result[0].branchInfo).toBeUndefined();
      expect(result.find((m) => m.id === 'b1')!.branchInfo)
        .toEqual({ total: 2, current: 1, selectionKey: '__root__' });
    });

    // RU-03.1 v2 verify32 신규-A: the SDK's real manual-compact shape — the summary
    // hangs from the boundary and the /compact echo from the summary, yet both are
    // stamped EARLIER than the boundary. The chat view hides the echo only when a
    // boundary precedes it in the list, so the sort must not lift a child above
    // the message it hangs from.
    it('keeps a manual /compact echo and its summary below the boundary they hang from', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: 'b1', type: 'system' }];
      const boundary: HistoryMessage = {
        id: 'b1', type: 'system', subtype: 'compact_boundary',
        content: 'Conversation compacted', timestamp: '2026-12-10T01:00:10.500Z',
      };
      const summaryEcho: HistoryMessage = {
        id: 'sum1', type: 'user', parentId: 'b1',
        content: 'This session is being continued from a previous conversation that ran out of context.',
        timestamp: '2026-12-10T01:00:10.499Z',
      };
      const commandEcho: HistoryMessage = {
        id: 'cmd1', type: 'user', parentId: 'sum1', content: '/compact', timestamp: '2026-12-10T01:00:10.483Z',
      };
      const nextPrompt: HistoryMessage = {
        id: 'u4', type: 'user', parentId: 'cmd1', content: 'Say "FOUR" only', timestamp: '2026-12-10T01:00:20.000Z',
      };
      const reply: HistoryMessage = {
        id: 'a4', type: 'assistant', parentId: 'u4', content: 'FOUR', timestamp: '2026-12-10T01:00:21.000Z',
      };

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockGetActiveRawBranch.mockReturnValue({ messages: rawMessages, branchPoints: {} } as any);
      // Tree order (what the transform emits)
      mockTransformToHistoryMessages.mockReturnValue([boundary, summaryEcho, commandEcho, nextPrompt, reply]);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      expect(result.map((m) => m.id)).toEqual(['b1', 'sum1', 'cmd1', 'u4', 'a4']);
    });

    it('still interleaves separate flows by time (main dialogue vs background task notifications)', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: 'u1', type: 'user' }];
      const ts = (s: number) => `2026-12-10T01:00:${String(s).padStart(2, '0')}.000Z`;
      // Tree-walk order: the main flow's whole subtree first, then the sibling
      // notification subtree that hangs from the same prompt but happened between.
      const messages: HistoryMessage[] = [
        { id: 'u1', type: 'user', content: 'start a background job', timestamp: ts(1) },
        { id: 'a1', type: 'assistant', parentId: 'u1', content: 'started', timestamp: ts(2) },
        { id: 'u2', type: 'user', parentId: 'a1', content: 'next', timestamp: ts(5) },
        { id: 'a2', type: 'assistant', parentId: 'u2', content: 'ok', timestamp: ts(6) },
        { id: 'n1', type: 'task_notification', parentId: 'u1', content: 'job done', timestamp: ts(3) },
        { id: 'na1', type: 'assistant', parentId: 'n1', content: 'job finished', timestamp: ts(4) },
      ];

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockGetActiveRawBranch.mockReturnValue({ messages: rawMessages, branchPoints: {} } as any);
      mockTransformToHistoryMessages.mockReturnValue(messages);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      expect(result.map((m) => m.id)).toEqual(['u1', 'a1', 'n1', 'na1', 'u2', 'a2']);
    });

    it('should skip hidden compact echoes when picking a user-message carrier without a divider', async () => {
      manager.create('s1');
      const rawMessages = [{ uuid: 'u1', type: 'user' }];
      const commandEcho: HistoryMessage = {
        id: 'cmd1', type: 'user', content: '/compact', timestamp: '2026-07-10T13:30:00.000Z',
      };
      const summaryEcho: HistoryMessage = {
        id: 'sum1', type: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context.',
        timestamp: '2026-07-10T13:32:20.735Z',
      };
      const visibleUser: HistoryMessage = {
        id: 'u1', type: 'user', content: '계속 진행해줘', timestamp: '2026-07-10T13:33:00.000Z',
      };

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockParseJSONLFile.mockResolvedValue(rawMessages as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockBuildRawMessageTree.mockReturnValue({ roots: [], nodeMap: new Map() } as any);
      mockGetDefaultRawBranchSelections.mockReturnValue({});
      mockGetActiveRawBranch.mockReturnValue({
        messages: rawMessages,
        branchPoints: {
          __root__: { total: 2, current: 0, selectionKey: '__root__' },
        },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      mockTransformToHistoryMessages.mockReturnValue([commandEcho, summaryEcho, visibleUser]);

      const result = await manager.reloadFromJSONL('s1', 'test-project');

      expect(result.find((m) => m.id === 'cmd1')!.branchInfo).toBeUndefined();
      expect(result.find((m) => m.id === 'sum1')!.branchInfo).toBeUndefined();
      expect(result.find((m) => m.id === 'u1')!.branchInfo)
        .toEqual({ total: 2, current: 0, selectionKey: '__root__' });
    });

    it('should not setMessages for empty JSONL when branchSelections is provided', async () => {
      manager.create('s1');
      const originalMessages = [makeMsg('keep')];
      manager.setMessages('s1', originalMessages);

      mockGetSessionFilePath.mockReturnValue('/path/to/s1.jsonl');
      mockParseJSONLFile.mockResolvedValue([]);

      const result = await manager.reloadFromJSONL('s1', 'test-project', {});

      expect(result).toEqual([]);
      // Buffer should remain unchanged
      expect(manager.get('s1')!.messages).toEqual(originalMessages);
    });
  });

  describe('RU-01.2.1 v2 #59 — loadOnce: one first load per session', () => {
    // Each transcript read waits until the test releases it (with messages, or an error).
    let reads: Array<(result: HistoryMessage[] | Error) => void>;

    beforeEach(() => {
      reads = [];
      vi.mocked(sessionService.getSessionProvider).mockResolvedValue('codex');
      vi.mocked(sessionService.getSessionMessages).mockImplementation(() => new Promise((resolve, reject) => {
        reads.push((result) => (result instanceof Error
          ? reject(result)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          : resolve({ messages: result, pagination: { total: result.length, limit: 100000, offset: 0, hasMore: false }, lastAgentCommand: null, branchPoints: {} } as any)));
      }));
    });

    afterEach(() => {
      vi.mocked(sessionService.getSessionProvider).mockResolvedValue('claude');
      vi.mocked(sessionService.getSessionMessages).mockReset();
    });

    it('a caller that comes while the first reads gets the same load — one read, both see the history', async () => {
      const first = manager.loadOnce('c1', 'p')!;
      expect(first.started).toBe(true);
      // Registered and still empty while it reads — not an empty conversation.
      expect(manager.get('c1')!.messages).toEqual([]);
      const second = manager.loadOnce('c1', 'p');
      // Story 66.4: with the read's live progress — the same object for every caller.
      expect(second).toEqual({ done: first.done, started: false, progress: first.progress });
      expect(second!.progress).toBe(first.progress);
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      const history = [makeMsg('u1', 'user'), makeMsg('a1')];
      reads[0](history);
      await Promise.all([first.done, second!.done]);
      expect(sessionService.getSessionMessages).toHaveBeenCalledTimes(1);
      expect(manager.get('c1')!.messages).toEqual(history);
      // Filled: no load any more — the buffer answers.
      expect(manager.loadOnce('c1', 'p')).toBeUndefined();
    });

    it('a failure reaches every caller and destroys the buffer; the next call reads again', async () => {
      const first = manager.loadOnce('c1', 'p')!;
      const second = manager.loadOnce('c1', 'p')!;
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      reads[0](new Error('EIO'));
      await expect(first.done).rejects.toThrow('EIO');
      await expect(second.done).rejects.toThrow('EIO');
      expect(manager.get('c1')).toBeUndefined();
      const again = manager.loadOnce('c1', 'p')!;
      expect(again.started).toBe(true);
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      reads[1]([makeMsg('a1')]);
      await again.done;
      expect(manager.get('c1')!.messages.map((m) => m.id)).toEqual(['a1']);
    });

    it('destroy drops the load: the next call reads again, and the older read never overwrites the newer buffer', async () => {
      const old = manager.loadOnce('c1', 'p')!;
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      manager.destroy('c1');
      const fresh = manager.loadOnce('c1', 'p')!;
      expect(fresh.started).toBe(true);
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      const newer = [makeMsg('new')];
      reads[1](newer);
      await fresh.done;
      reads[0]([makeMsg('old')]);
      await old.done;
      expect(manager.get('c1')!.messages).toEqual(newer);
    });

    it('a session that already has a buffer starts no load', () => {
      manager.create('c2');
      expect(manager.loadOnce('c2', 'p')).toBeUndefined();
      expect(sessionService.getSessionProvider).not.toHaveBeenCalled();
    });
  });

  describe('Story 66.4 — the gate also fills an existing buffer (fillOnce), and a new conversation is said to have none', () => {
    // Each transcript read waits until the test releases it; it keeps the progress object it was handed.
    let reads: Array<{ progress?: { bytesRead: number }; release: (result: HistoryMessage[] | Error) => void }>;
    const at = (ms: number, m: HistoryMessage): HistoryMessage => ({ ...m, timestamp: new Date(ms).toISOString() });
    const ids = (sessionId: string) => manager.get(sessionId)!.messages.map((m) => m.id);

    beforeEach(() => {
      reads = [];
      vi.mocked(sessionService.getSessionProvider).mockResolvedValue('codex');
      vi.mocked(sessionService.getSessionMessages).mockImplementation((_slug, _sid, _opts, progress) => new Promise((resolve, reject) => {
        reads.push({
          progress,
          release: (result) => (result instanceof Error
            ? reject(result)
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            : resolve({ messages: result, pagination: { total: result.length, limit: 100000, offset: 0, hasMore: false }, lastAgentCommand: null, branchPoints: {} } as any)),
        });
      }));
    });

    afterEach(() => {
      vi.mocked(sessionService.getSessionProvider).mockResolvedValue('claude');
      vi.mocked(sessionService.getSessionMessages).mockReset();
    });

    it('a stream\'s buffer made empty is unread: one read fills it, shared by every caller and by loadOnce; a failure leaves it in place, unread', async () => {
      const buffer = manager.create('c1', true);
      expect(buffer.unread).toBe(true);
      const fill = manager.fillOnce('c1', 'p')!;
      expect(fill.started).toBe(true);
      const join = manager.fillOnce('c1', 'p')!;
      expect(join).toEqual({ done: fill.done, started: false, progress: fill.progress });
      expect(manager.loadOnce('c1', 'p')).toEqual({ done: fill.done, started: false, progress: fill.progress });
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      // The read counts into the gate's progress — what a waiting join reports.
      expect(reads[0].progress).toBe(fill.progress);

      reads[0].release(new Error('EIO'));
      await expect(fill.done).rejects.toThrow('EIO');
      await expect(join.done).rejects.toThrow('EIO');
      expect(manager.get('c1')).toBe(buffer); // a running turn's buffer is never dropped
      expect(buffer.unread).toBe(true); // …nor taken for an empty conversation

      const again = manager.fillOnce('c1', 'p')!;
      expect(again.started).toBe(true);
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      reads[1].release([makeMsg('u1', 'user'), makeMsg('a1')]);
      await again.done;
      expect(ids('c1')).toEqual(['u1', 'a1']);
      expect(buffer.unread).toBeUndefined();
      // Read: nothing left to fill.
      expect(manager.fillOnce('c1', 'p')).toBeUndefined();
      expect(sessionService.getSessionMessages).toHaveBeenCalledTimes(2);
    });

    it('nothing to fill: no buffer (loadOnce makes one), or one a read placed', () => {
      expect(manager.fillOnce('none', 'p')).toBeUndefined();
      manager.create('placed');
      manager.setMessages('placed', [makeMsg('a')]);
      expect(manager.fillOnce('placed', 'p')).toBeUndefined();
      expect(sessionService.getSessionMessages).not.toHaveBeenCalled();
    });

    it('`before` (a running turn\'s start): the read places the prior turns only — the turn\'s own messages are its replay\'s', async () => {
      const start = Date.now();
      manager.create('c1', true);
      const fill = manager.fillOnce('c1', 'p', { before: start })!;
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      reads[0].release([
        at(start - 2000, makeMsg('u1', 'user')),
        at(start - 1000, makeMsg('a1')),
        at(start, makeMsg('u2', 'user')),
        at(start + 500, makeMsg('a2')),
      ]);
      await fill.done;
      expect(ids('c1')).toEqual(['u1', 'a1']);
    });

    it('a turn-end reload waits for the gate read in flight — the later read is the one the buffer keeps', async () => {
      manager.create('c1', true);
      const fill = manager.fillOnce('c1', 'p', { before: Date.now() })!;
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      const turnEnd = manager.reloadFromJSONL('c1', 'p');
      await new Promise((r) => setTimeout(r, 20));
      expect(reads).toHaveLength(1); // the turn end has not read yet

      reads[0].release([makeMsg('older', 'user')]);
      await fill.done;
      await vi.waitFor(() => expect(reads).toHaveLength(2));
      reads[1].release([makeMsg('older', 'user'), makeMsg('newer')]);
      await turnEnd;
      expect(ids('c1')).toEqual(['older', 'newer']);
    });

    it('confirmNoHistory: a new conversation\'s empty buffer is its history — never a buffer a read is filling, nor one holding messages', async () => {
      const fresh = manager.create('n1', true);
      manager.confirmNoHistory('n1');
      expect(fresh.unread).toBeUndefined();
      expect(manager.fillOnce('n1', 'p')).toBeUndefined(); // nothing to read for

      const reading = manager.create('n2', true);
      const fill = manager.fillOnce('n2', 'p')!;
      manager.confirmNoHistory('n2');
      expect(reading.unread).toBe(true);
      await vi.waitFor(() => expect(reads).toHaveLength(1));
      reads[0].release([makeMsg('a')]);
      await fill.done;

      manager.confirmNoHistory('no-buffer'); // nothing to confirm — and nothing made
      expect(manager.get('no-buffer')).toBeUndefined();
    });

    it('a fork\'s seed (setMessages) is the history a join answers with', () => {
      const seeded = manager.create('f1', true);
      manager.setMessages('f1', [makeMsg('copied')]);
      expect(seeded.unread).toBeUndefined();
      expect(manager.fillOnce('f1', 'p')).toBeUndefined();
    });
  });

  describe('multiple sessions independence', () => {
    it('should manage sessions independently', () => {
      manager.create('s1');
      manager.create('s2');
      manager.setMessages('s1', [makeMsg('a')]);
      manager.setMessages('s2', [makeMsg('b'), makeMsg('c')]);
      manager.setStreaming('s1', true);

      expect(manager.get('s1')!.messages).toHaveLength(1);
      expect(manager.get('s2')!.messages).toHaveLength(2);
      expect(manager.get('s1')!.streaming).toBe(true);
      expect(manager.get('s2')!.streaming).toBe(false);
    });
  });

  describe('server restart (fresh manager)', () => {
    it('should start empty', () => {
      const fresh = new SessionBufferManager();
      expect(fresh.size).toBe(0);
      expect(fresh.get('any')).toBeUndefined();
    });
  });
});
