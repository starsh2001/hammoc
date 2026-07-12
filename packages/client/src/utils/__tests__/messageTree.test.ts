import { describe, it, expect } from 'vitest';
import type { HistoryMessage } from '@hammoc/shared';
import { getBaseUuid, computeTurnGroups } from '../messageTree';

const UUID_A = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const UUID_B = 'b2c3d4e5-f6a7-8901-bcde-f12345678901';

function makeMsg(id: string, type: HistoryMessage['type'] = 'assistant'): HistoryMessage {
  return { id, type, content: `msg-${id}`, timestamp: '2026-01-01T00:00:00Z' };
}

describe('messageTree', () => {
  describe('getBaseUuid', () => {
    it('returns UUID for plain message ID', () => {
      expect(getBaseUuid(UUID_A)).toBe(UUID_A);
    });

    it('extracts base UUID from text split ID', () => {
      expect(getBaseUuid(`${UUID_A}-text-3`)).toBe(UUID_A);
    });

    it('extracts base UUID from tool split ID', () => {
      expect(getBaseUuid(`${UUID_A}-tool-xyz`)).toBe(UUID_A);
    });

    it('extracts base UUID from thinking split ID', () => {
      expect(getBaseUuid(`${UUID_A}-thinking`)).toBe(UUID_A);
    });

    it('returns original for non-UUID ID', () => {
      expect(getBaseUuid('some-random-id')).toBe('some-random-id');
    });
  });

  describe('computeTurnGroups', () => {
    it('returns empty array for empty messages', () => {
      expect(computeTurnGroups([])).toEqual([]);
    });

    it('creates singleton groups for messages with different base UUIDs', () => {
      const msgs = [makeMsg(UUID_A, 'user'), makeMsg(UUID_B)];
      const groups = computeTurnGroups(msgs);

      expect(groups).toHaveLength(2);
      expect(groups[0]).toEqual({ groupId: UUID_A, messages: [msgs[0]] });
      expect(groups[1]).toEqual({ groupId: UUID_B, messages: [msgs[1]] });
    });

    it('groups consecutive messages sharing the same base UUID', () => {
      const msgs = [
        makeMsg(UUID_A),
        makeMsg(`${UUID_A}-tool-abc`, 'tool_use'),
        makeMsg(`${UUID_A}-text-2`),
      ];
      const groups = computeTurnGroups(msgs);

      expect(groups).toHaveLength(1);
      expect(groups[0].groupId).toBe(UUID_A);
      expect(groups[0].messages).toHaveLength(3);
    });

    it('splits groups when base UUID changes', () => {
      const msgs = [
        makeMsg(UUID_A),
        makeMsg(`${UUID_A}-tool-abc`, 'tool_use'),
        makeMsg(UUID_B, 'user'),
        makeMsg(`${UUID_B}-text-1`),
      ];
      const groups = computeTurnGroups(msgs);

      expect(groups).toHaveLength(2);
      expect(groups[0].groupId).toBe(UUID_A);
      expect(groups[0].messages).toHaveLength(2);
      expect(groups[1].groupId).toBe(UUID_B);
      expect(groups[1].messages).toHaveLength(2);
    });

    it('handles interleaved user-assistant pattern', () => {
      const msgs = [
        makeMsg(UUID_A, 'user'),
        makeMsg(UUID_B),
        makeMsg(`${UUID_B}-tool-x`, 'tool_use'),
        makeMsg(`${UUID_B}-text-1`),
      ];
      const groups = computeTurnGroups(msgs);

      expect(groups).toHaveLength(2);
      expect(groups[0].messages).toHaveLength(1);
      expect(groups[1].messages).toHaveLength(3);
    });

    it('treats non-UUID IDs as their own groups', () => {
      const msgs = [
        makeMsg('system-compact', 'system'),
        makeMsg(UUID_A),
        makeMsg(`${UUID_A}-tool-y`, 'tool_use'),
      ];
      const groups = computeTurnGroups(msgs);

      expect(groups).toHaveLength(2);
      expect(groups[0].groupId).toBe('system-compact');
      expect(groups[0].messages).toHaveLength(1);
      expect(groups[1].groupId).toBe(UUID_A);
      expect(groups[1].messages).toHaveLength(2);
    });
  });
});
