import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SessionService, sessionService } from '../sessionService.js';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

// Mock fs/promises
vi.mock('fs/promises');
vi.mock('fs', () => ({
  existsSync: vi.fn(() => true),
}));

// Mock historyParser for content search tests
vi.mock('../historyParser.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../historyParser.js')>();
  return {
    ...original,
    parseJSONLFile: vi.fn().mockResolvedValue([]),
  };
});

const mockFs = vi.mocked(fs);

// Mock data
const mockSessionsIndex = {
  version: 1,
  entries: [
    {
      sessionId: 'session-123',
      firstPrompt: 'Create a React component',
      messageCount: 15,
      created: '2026-01-30T10:00:00Z',
      modified: '2026-01-30T11:30:00Z',
    },
    {
      sessionId: 'session-456',
      firstPrompt: 'Fix the bug in auth',
      messageCount: 8,
      created: '2026-01-29T14:00:00Z',
      modified: '2026-01-29T15:00:00Z',
    },
  ],
};

describe('SessionService', () => {
  let service: SessionService;

  beforeEach(async () => {
    service = new SessionService();
    vi.clearAllMocks();
    // Restore existsSync default (resetAllMocks in afterEach clears factory impl)
    const { existsSync } = await import('fs');
    vi.mocked(existsSync).mockReturnValue(true);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('encodeProjectPath', () => {
    it('should keep the leading hyphen on Unix-style paths (matches Claude CLI)', () => {
      // The CLI encodes the leading / to - as well; stripping it splits the
      // project across two ~/.claude/projects/ directories on POSIX.
      const result = service.encodeProjectPath('/Users/username/myproject');
      expect(result).toBe('-Users-username-myproject');
    });

    it('should encode Windows-style paths correctly', () => {
      const result = service.encodeProjectPath('C:\\Users\\username\\myproject');
      // Both : and \ are replaced with -, resulting in C--
      expect(result).toBe('C--Users-username-myproject');
    });

    it('should handle paths with multiple separators', () => {
      const result = service.encodeProjectPath('/path/to/deep/project');
      expect(result).toBe('-path-to-deep-project');
    });
  });

  describe('getSessionIndexEntries', () => {
    it('reads one metadata index and returns only the requested conversations', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));
      const entries = await service.getSessionIndexEntries('project', ['session-123', 'missing']);
      expect([...entries.keys()]).toEqual(['session-123']);
      expect(entries.get('session-123')).toEqual(mockSessionsIndex.entries[0]);
      expect(mockFs.readFile).toHaveBeenCalledTimes(1);
      expect(mockFs.readdir).not.toHaveBeenCalled();
    });

    it('keeps unavailable labels empty when the metadata index cannot be read', async () => {
      mockFs.readFile.mockRejectedValue(new Error('EIO'));
      expect(await service.getSessionIndexEntries('project', ['session-123'])).toEqual(new Map());
      expect(mockFs.readdir).not.toHaveBeenCalled();
    });
  });

  describe('getSessionsDir', () => {
    it('should return correct sessions directory path', () => {
      const projectPath = '/Users/test/project';
      const result = service.getSessionsDir(projectPath);

      const expected = path.join(os.homedir(), '.claude', 'projects', '-Users-test-project');
      expect(result).toBe(expected);
    });
  });

  describe('getSessionsIndexPath', () => {
    it('should return correct sessions-index.json path', () => {
      const projectPath = '/Users/test/project';
      const result = service.getSessionsIndexPath(projectPath);

      const expected = path.join(
        os.homedir(),
        '.claude',
        'projects',
        '-Users-test-project',
        'sessions-index.json'
      );
      expect(result).toBe(expected);
    });
  });

  describe('listSessions', () => {
    it('should return parsed sessions from sessions-index.json', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await service.listSessions('/project/path');

      expect(result).toHaveLength(2);
      expect(result[0].sessionId).toBe('session-123');
      expect(result[0].firstPrompt).toBe('Create a React component');
      expect(result[0].messageCount).toBe(15);
      expect(result[0].created).toBeInstanceOf(Date);
      expect(result[0].modified).toBeInstanceOf(Date);
    });

    it('should return empty array if file does not exist', async () => {
      mockFs.readFile.mockRejectedValue(new Error('ENOENT'));

      const result = await service.listSessions('/project/path');

      expect(result).toEqual([]);
    });

    it('should return empty array for invalid JSON', async () => {
      mockFs.readFile.mockResolvedValue('invalid json');

      const result = await service.listSessions('/project/path');

      expect(result).toEqual([]);
    });

    it('should return empty array if entries is not an array', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({ version: 1 }));

      const result = await service.listSessions('/project/path');

      expect(result).toEqual([]);
    });

    it('should include projectSlug in returned sessions', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await service.listSessions('/project/path');

      expect(result[0].projectSlug).toBe('-project-path');
    });
  });

  describe('sessionExists', () => {
    it('should return true if session exists', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await service.sessionExists('/project/path', 'session-123');

      expect(result).toBe(true);
    });

    it('should return false if session does not exist', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await service.sessionExists('/project/path', 'nonexistent');

      expect(result).toBe(false);
    });
  });

  describe('getSession', () => {
    it('should return session by ID', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await service.getSession('/project/path', 'session-456');

      expect(result).not.toBeNull();
      expect(result?.sessionId).toBe('session-456');
      expect(result?.firstPrompt).toBe('Fix the bug in auth');
    });

    it('should return null if session not found', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await service.getSession('/project/path', 'nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('isValidSessionId', () => {
    it('should return true for valid alphanumeric session ID', () => {
      expect(service.isValidSessionId('session-123')).toBe(true);
      expect(service.isValidSessionId('abc_def_123')).toBe(true);
      expect(service.isValidSessionId('ValidSessionId')).toBe(true);
    });

    it('should return false for invalid session IDs', () => {
      expect(service.isValidSessionId('')).toBe(false);
      expect(service.isValidSessionId(null as unknown as string)).toBe(false);
      expect(service.isValidSessionId(undefined as unknown as string)).toBe(false);
      expect(service.isValidSessionId('session with spaces')).toBe(false);
      expect(service.isValidSessionId('session/path')).toBe(false);
      expect(service.isValidSessionId('../malicious')).toBe(false);
    });
  });

  // Story 3.3: Session List API tests
  describe('sessionService singleton', () => {
    it('should export a singleton instance', () => {
      expect(sessionService).toBeInstanceOf(SessionService);
    });
  });

  describe('getProjectPathBySlug', () => {
    it('should return originalPath when projectSlug exists', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/Users/test/my-project',
          entries: [],
        })
      );

      const result = await service.getProjectPathBySlug('project-hash');

      expect(result).toBe('/Users/test/my-project');
    });

    it('should return null when projectSlug does not exist', async () => {
      mockFs.readFile.mockRejectedValue(new Error('ENOENT'));

      const result = await service.getProjectPathBySlug('nonexistent');

      expect(result).toBeNull();
    });

    it('should return null when originalPath is missing', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          entries: [],
        })
      );

      const result = await service.getProjectPathBySlug('project-hash');

      expect(result).toBeNull();
    });
  });

  describe('truncateFirstPrompt', () => {
    it('should not truncate text under 100 chars', () => {
      const text = 'Short text';
      expect(service.truncateFirstPrompt(text)).toBe(text);
    });

    it('should not truncate text exactly 100 chars', () => {
      const text = 'A'.repeat(100);
      expect(service.truncateFirstPrompt(text)).toBe(text);
    });

    it('should truncate text over 100 chars with ellipsis', () => {
      const text = 'A'.repeat(150);
      const result = service.truncateFirstPrompt(text);

      expect(result.length).toBe(100);
      expect(result.endsWith('...')).toBe(true);
      expect(result).toBe('A'.repeat(97) + '...');
    });

    it('should handle empty string', () => {
      expect(service.truncateFirstPrompt('')).toBe('');
    });

    it('should handle null/undefined', () => {
      expect(service.truncateFirstPrompt(null as unknown as string)).toBe('');
      expect(service.truncateFirstPrompt(undefined as unknown as string)).toBe('');
    });

    it('should respect custom maxLength', () => {
      const text = 'Hello World!';
      const result = service.truncateFirstPrompt(text, 8);

      expect(result).toBe('Hello...');
      expect(result.length).toBe(8);
    });

    // Story BS-16 / UX-001: the SDK transcript keeps the engine-only saved-path
    // note, and the session list reads that transcript. Without the strip, a
    // session started by attaching a file with no prompt would be titled with the
    // bracketed instruction — an internal string leaking into a naming surface.
    it('ignores the text-attachment saved-path note when picking a preview', () => {
      const note =
        '[Attached text file saved into the project — read it with the Read tool when needed:\n- /proj/.hammoc/uploads/notes.md]';

      expect(service.truncateFirstPrompt(note)).toBe('');
      expect(service.truncateFirstPrompt(`이 파일 봐줘\n\n${note}`)).toBe('이 파일 봐줘');
    });
  });

  describe('parseDate (private method)', () => {
    it('should parse valid ISO date string', () => {
      const result = (service as unknown as { parseDate: (s: string) => number }).parseDate(
        '2026-01-31T00:00:00Z'
      );
      expect(result).toBe(new Date('2026-01-31T00:00:00Z').getTime());
    });

    it('should return 0 for invalid date string', () => {
      const result = (service as unknown as { parseDate: (s: string) => number }).parseDate(
        'invalid-date'
      );
      expect(result).toBe(0);
    });

    it('should return 0 for empty string', () => {
      const result = (service as unknown as { parseDate: (s: string) => number }).parseDate('');
      expect(result).toBe(0);
    });
  });

  describe('listSessionsBySlug', () => {
    it('should return null for non-existent project', async () => {
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockReturnValueOnce(false);

      const result = await service.listSessionsBySlug('nonexistent');

      expect(result).toBeNull();
    });

    it('should return empty array for project with no sessions', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/test/project',
          entries: [],
        })
      );

      const result = await service.listSessionsBySlug('project-hash');

      expect(result).toEqual({ sessions: [], total: 0 });
    });

    it('should return sessions sorted by modified descending', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/test/project',
          entries: [
            {
              sessionId: 'old',
              modified: '2026-01-01T00:00:00Z',
              created: '2026-01-01T00:00:00Z',
              firstPrompt: 'Old session',
              messageCount: 1,
            },
            {
              sessionId: 'new',
              modified: '2026-01-31T00:00:00Z',
              created: '2026-01-31T00:00:00Z',
              firstPrompt: 'New session',
              messageCount: 2,
            },
            {
              sessionId: 'middle',
              modified: '2026-01-15T00:00:00Z',
              created: '2026-01-15T00:00:00Z',
              firstPrompt: 'Middle session',
              messageCount: 3,
            },
          ],
        })
      );

      const result = await service.listSessionsBySlug('project-hash');

      expect(result).not.toBeNull();
      expect(result!.sessions[0].sessionId).toBe('new');
      expect(result!.sessions[1].sessionId).toBe('middle');
      expect(result!.sessions[2].sessionId).toBe('old');
    });

    it('should truncate firstPrompt to 100 chars', async () => {
      const longPrompt = 'A'.repeat(150);
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/test/project',
          entries: [
            {
              sessionId: 's1',
              modified: '2026-01-01T00:00:00Z',
              created: '2026-01-01T00:00:00Z',
              firstPrompt: longPrompt,
              messageCount: 1,
            },
          ],
        })
      );

      const result = await service.listSessionsBySlug('project-hash');

      expect(result).not.toBeNull();
      expect(result!.sessions[0].firstPrompt.length).toBe(100);
      expect(result!.sessions[0].firstPrompt.endsWith('...')).toBe(true);
    });

    it('should preserve ISO 8601 date format in response', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/test/project',
          entries: [
            {
              sessionId: 's1',
              modified: '2026-01-31T14:22:00Z',
              created: '2026-01-15T09:30:00Z',
              firstPrompt: 'Test prompt',
              messageCount: 5,
            },
          ],
        })
      );

      const result = await service.listSessionsBySlug('project-hash');

      expect(result).not.toBeNull();
      expect(result!.sessions[0].created).toBe('2026-01-15T09:30:00Z');
      expect(result!.sessions[0].modified).toBe('2026-01-31T14:22:00Z');
    });

    it('should handle missing entries array', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/test/project',
        })
      );

      const result = await service.listSessionsBySlug('project-hash');

      expect(result).toEqual({ sessions: [], total: 0 });
    });
  });

  describe('listSessionsBySlug - active stream override', () => {
    const staleIndex = {
      entries: [
        { sessionId: 'streaming', firstPrompt: 'Old streaming session', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
        { sessionId: 'idle', firstPrompt: 'Recently finished session', messageCount: 2, created: '2026-01-10T00:00:00Z', modified: '2026-01-10T00:00:00Z' },
      ],
    };

    const mockStat = (mtime: Date) => ({
      mtimeMs: mtime.getTime(),
      mtime,
      birthtime: mtime,
    });

    it('fast path: sorts a streaming session first despite a stale index timestamp', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(staleIndex));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['streaming.jsonl', 'idle.jsonl'] as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockResolvedValue(mockStat(new Date('2026-01-10T00:00:00Z')) as any);

      const before = Date.now();
      const result = await service.listSessionsBySlug('project-hash', {
        limit: 10,
        activeStreamStartTimes: new Map([['streaming', before]]),
      });

      expect(result).not.toBeNull();
      expect(result!.sessions.map(s => s.sessionId)).toEqual(['streaming', 'idle']);
      // Streaming session's displayed timestamp is live, not the stale index value
      expect(new Date(result!.sessions[0].modified).getTime()).toBeGreaterThanOrEqual(before);
      // Idle session keeps its on-disk timestamp
      expect(result!.sessions[1].modified).toBe('2026-01-10T00:00:00.000Z');
    });

    it('fast path: breaks ties between concurrent streams by most recent turn start', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(staleIndex));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['streaming.jsonl', 'idle.jsonl'] as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockResolvedValue(mockStat(new Date('2026-01-10T00:00:00Z')) as any);

      const result = await service.listSessionsBySlug('project-hash', {
        limit: 10,
        activeStreamStartTimes: new Map([
          ['streaming', 1000],
          ['idle', 2000],
        ]),
      });

      expect(result).not.toBeNull();
      expect(result!.sessions.map(s => s.sessionId)).toEqual(['idle', 'streaming']);
    });

    it('full path: overrides modified and sorts a streaming session first', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(staleIndex));
      // A Claude session is listed by its file (RU-09.1.2 v2 #20).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['streaming.jsonl', 'idle.jsonl'] as any);
      // ...and dated by it, as the page path is (RU-09.1.2 v2 #52).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockResolvedValue(mockStat(new Date('2026-01-10T00:00:00Z')) as any);

      const before = Date.now();
      const result = await service.listSessionsBySlug('project-hash', {
        activeStreamStartTimes: new Map([['streaming', before]]),
      });

      expect(result).not.toBeNull();
      expect(result!.sessions.map(s => s.sessionId)).toEqual(['streaming', 'idle']);
      expect(new Date(result!.sessions[0].modified).getTime()).toBeGreaterThanOrEqual(before);
      expect(result!.sessions[1].modified).toBe('2026-01-10T00:00:00.000Z');
    });
  });

  describe('listSessionsBySlug - pinned sessions', () => {
    const pinIndex = {
      entries: [
        { sessionId: 'pinned-old', firstPrompt: 'Old pinned task', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
        { sessionId: 'recent', firstPrompt: 'Recent task', messageCount: 2, created: '2026-01-10T00:00:00Z', modified: '2026-01-10T00:00:00Z' },
      ],
    };

    const mockStat = (mtime: Date) => ({
      mtimeMs: mtime.getTime(),
      mtime,
      birthtime: mtime,
    });
    // Each transcript's mtime matches its index entry (the list's time is the file's — RU-09.1.2 v2 #52).
    const statLikeIndex = () =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockImplementation((async (p: string) => mockStat(new Date(String(p).includes('pinned-old') ? '2026-01-01T00:00:00Z' : '2026-01-10T00:00:00Z'))) as any);

    it('fast path: sorts a pinned session above newer unpinned ones (lands on page 1)', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(pinIndex));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['pinned-old.jsonl', 'recent.jsonl'] as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockResolvedValue(mockStat(new Date('2026-01-01T00:00:00Z')) as any);

      const result = await service.listSessionsBySlug('project-hash', {
        limit: 10,
        pinnedSessionIds: new Set(['pinned-old']),
      });

      expect(result).not.toBeNull();
      expect(result!.sessions.map(s => s.sessionId)).toEqual(['pinned-old', 'recent']);
    });

    it('fast path: a pinned session outranks a streaming one (owner-decided tier order)', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(pinIndex));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['pinned-old.jsonl', 'recent.jsonl'] as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockResolvedValue(mockStat(new Date('2026-01-01T00:00:00Z')) as any);

      const result = await service.listSessionsBySlug('project-hash', {
        limit: 10,
        pinnedSessionIds: new Set(['pinned-old']),
        activeStreamStartTimes: new Map([['recent', Date.now()]]),
      });

      expect(result).not.toBeNull();
      expect(result!.sessions.map(s => s.sessionId)).toEqual(['pinned-old', 'recent']);
    });

    it('full path: sorts a pinned session above newer unpinned ones', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(pinIndex));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['pinned-old.jsonl', 'recent.jsonl'] as any);
      statLikeIndex();

      const result = await service.listSessionsBySlug('project-hash', {
        pinnedSessionIds: new Set(['pinned-old']),
      });

      expect(result).not.toBeNull();
      expect(result!.sessions.map(s => s.sessionId)).toEqual(['pinned-old', 'recent']);
    });

    it('search: pin does not re-rank results (recency ordering kept)', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(pinIndex));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['pinned-old.jsonl', 'recent.jsonl'] as any);
      statLikeIndex();

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'task',
        pinnedSessionIds: new Set(['pinned-old']),
      });

      expect(result).not.toBeNull();
      expect(result!.sessions.map(s => s.sessionId)).toEqual(['recent', 'pinned-old']);
    });
  });

  describe('listSessionsBySlug - BS-34 runner groups', () => {
    // Newest first: s1 … s6 (s1 newest). Group G = s2, s5, s6.
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6'];
    const groupIndex = {
      entries: ids.map((sessionId, i) => ({
        sessionId,
        firstPrompt: `task ${sessionId}`,
        messageCount: 1,
        created: '2026-01-01T00:00:00Z',
        modified: new Date(Date.UTC(2026, 0, 20 - i)).toISOString(),
      })),
    };
    const groupOf = (sessionId: string) => (['s2', 's5', 's6'].includes(sessionId) ? 'G' : undefined);

    beforeEach(() => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(groupIndex));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(ids.map(id => `${id}.jsonl`) as any);
      const mtime = new Date('2026-01-01T00:00:00Z');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockResolvedValue({ mtimeMs: mtime.getTime(), mtime, birthtime: mtime } as any);
    });

    it('pulls a group up to its best-ranked member and never ends a page inside it', async () => {
      const first = await service.listSessionsBySlug('project-hash', { limit: 2, groupOf });
      // s1, then G (s2, s5, s6) runs past the limit of 2.
      expect(first!.sessions.map(s => s.sessionId)).toEqual(['s1', 's2', 's5', 's6']);

      // The next page's offset is the rows already delivered.
      const second = await service.listSessionsBySlug('project-hash', { limit: 2, offset: 4, groupOf });
      expect(second!.sessions.map(s => s.sessionId)).toEqual(['s3', 's4']);
    });

    it('search results ignore groups (flat recency list)', async () => {
      const result = await service.listSessionsBySlug('project-hash', { limit: 10, query: 'task', groupOf });
      expect(result!.sessions.map(s => s.sessionId)).toEqual(ids);
    });
  });

  // Story 23.1: Session search tests
  describe('listSessionsBySlug - metadata search', () => {
    const mockIndexWithSearch = {
      originalPath: '/test/project',
      entries: [
        {
          sessionId: 'session-abc',
          firstPrompt: 'Create a React component for dashboard',
          messageCount: 10,
          created: '2026-01-01T00:00:00Z',
          modified: '2026-01-03T00:00:00Z',
        },
        {
          sessionId: 'session-def',
          firstPrompt: 'Fix authentication bug',
          messageCount: 5,
          created: '2026-01-02T00:00:00Z',
          modified: '2026-01-02T00:00:00Z',
        },
        {
          sessionId: 'session-ghi',
          firstPrompt: 'Refactor API endpoints',
          messageCount: 8,
          created: '2026-01-03T00:00:00Z',
          modified: '2026-01-01T00:00:00Z',
        },
      ],
    };

    it('should return all sessions when query is empty (backward compatible)', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      const result = await service.listSessionsBySlug('project-hash', {});

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(3);
    });

    it('should return all sessions when query is undefined', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      const result = await service.listSessionsBySlug('project-hash', { query: undefined });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(3);
    });

    it('should filter by firstPrompt match (case-insensitive)', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      const result = await service.listSessionsBySlug('project-hash', { query: 'react' });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      expect(result!.sessions[0].sessionId).toBe('session-abc');
      expect(result!.total).toBe(1);
    });

    it('should filter by sessionId match', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      const result = await service.listSessionsBySlug('project-hash', { query: 'def' });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      expect(result!.sessions[0].sessionId).toBe('session-def');
    });

    it('should filter by session name match', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'dashboard work',
        sessionNames: {
          'session-ghi': 'Dashboard Work Session',
        },
      });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      expect(result!.sessions[0].sessionId).toBe('session-ghi');
    });

    it('should return empty list when no matches', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      const result = await service.listSessionsBySlug('project-hash', { query: 'nonexistent-xyz' });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(0);
      expect(result!.total).toBe(0);
    });

    it('should be case-insensitive for all metadata fields', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      const result = await service.listSessionsBySlug('project-hash', { query: 'FIX AUTHENTICATION' });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      expect(result!.sessions[0].sessionId).toBe('session-def');
    });

    it('should return multiple matches', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockIndexWithSearch));

      // 'session-' appears in all session IDs
      const result = await service.listSessionsBySlug('project-hash', { query: 'session-' });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(3);
      expect(result!.total).toBe(3);
    });
  });

  describe('listSessionsBySlug - search with pagination (fast path)', () => {
    it('should filter before pagination and return correct total', async () => {
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockReturnValue(true);

      const indexData = {
        entries: [
          { sessionId: 's1', firstPrompt: 'React component', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
          { sessionId: 's2', firstPrompt: 'Vue component', messageCount: 2, created: '2026-01-02T00:00:00Z', modified: '2026-01-02T00:00:00Z' },
          { sessionId: 's3', firstPrompt: 'React hooks', messageCount: 3, created: '2026-01-03T00:00:00Z', modified: '2026-01-03T00:00:00Z' },
        ],
      };

      mockFs.readFile.mockResolvedValue(JSON.stringify(indexData));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['s1.jsonl', 's2.jsonl', 's3.jsonl'] as any);

      const mockStat = (mtime: Date) => ({
        mtimeMs: mtime.getTime(),
        mtime,
        birthtime: mtime,
      });

      // Answered by file: the index is looked at too before it is read (Story 66.3).
      const mtimes: Record<string, Date> = {
        's1.jsonl': new Date('2026-01-01'),
        's2.jsonl': new Date('2026-01-02'),
        's3.jsonl': new Date('2026-01-03'),
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockImplementation((async (p: string) => (mtimes[path.basename(p)] ? mockStat(mtimes[path.basename(p)]) : undefined)) as any);

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'react',
        limit: 1,
        offset: 0,
      });

      expect(result).not.toBeNull();
      // 2 matches for 'react' (s1 and s3), but limit=1 so only 1 returned
      expect(result!.sessions).toHaveLength(1);
      expect(result!.total).toBe(2);
    });
  });

  describe('listSessionsBySlug - content search (fast path)', () => {
    it('should search JSONL content in fast path (limit>0, searchContent=true)', async () => {
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockReturnValue(true);

      const indexData = {
        entries: [
          { sessionId: 's1', firstPrompt: 'No match here', messageCount: 1, created: '2026-01-01T00:00:00Z', modified: '2026-01-01T00:00:00Z' },
          { sessionId: 's2', firstPrompt: 'Also no match', messageCount: 2, created: '2026-01-02T00:00:00Z', modified: '2026-01-02T00:00:00Z' },
        ],
      };

      mockFs.readFile.mockResolvedValue(JSON.stringify(indexData));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(['s1.jsonl', 's2.jsonl'] as any);

      const mockStat = (mtime: Date) => ({
        mtimeMs: mtime.getTime(),
        mtime,
        birthtime: mtime,
      });

      // Answered by file: the index is looked at too before it is read (Story 66.3).
      const mtimes: Record<string, Date> = { 's1.jsonl': new Date('2026-01-01'), 's2.jsonl': new Date('2026-01-02') };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockImplementation((async (p: string) => (mtimes[path.basename(p)] ? mockStat(mtimes[path.basename(p)]) : undefined)) as any);

      const { parseJSONLFile: mockParseJSONL } = await import('../historyParser.js');
      vi.mocked(mockParseJSONL).mockImplementation(async (filePath: string) => {
        if (filePath.includes('s1')) {
          return [
            { type: 'user', message: { content: 'Tell me about GraphQL' }, uuid: '1', timestamp: '2026-01-01T00:00:00Z' },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ] as any;
        }
        return [
          { type: 'user', message: { content: 'Hello world' }, uuid: '2', timestamp: '2026-01-02T00:00:00Z' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ] as any;
      });

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'graphql',
        searchContent: true,
        limit: 10,
        offset: 0,
      });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      expect(result!.sessions[0].sessionId).toBe('s1');
      expect(result!.total).toBe(1);
    });

    it('should cap content search at 100 unmatched sessions', async () => {
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockReturnValue(true);

      // Create 120 sessions, none matching by metadata
      const entries = Array.from({ length: 120 }, (_, i) => ({
        sessionId: `s${i}`,
        firstPrompt: 'No match',
        messageCount: 1,
        created: '2026-01-01T00:00:00Z',
        modified: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
      }));

      mockFs.readFile.mockResolvedValue(JSON.stringify({ entries }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(entries.map(e => `${e.sessionId}.jsonl`) as any);

      const mockStat = (i: number) => ({
        mtimeMs: i,
        mtime: new Date(i),
        birthtime: new Date(i),
      });

      // Answered by file (`s<i>.jsonl` → mtime i): the index is looked at too before it is read (Story 66.3).
      const transcriptNo = (p: string) => /^s(\d+)\.jsonl$/.exec(path.basename(p))?.[1];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockImplementation((async (p: string) => (transcriptNo(p) !== undefined ? mockStat(Number(transcriptNo(p))) : undefined)) as any);

      const { parseJSONLFile: mockParseJSONL } = await import('../historyParser.js');
      vi.mocked(mockParseJSONL).mockResolvedValue([
        { type: 'user', message: { content: 'target keyword found' }, uuid: '1', timestamp: '2026-01-01T00:00:00Z' },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any);

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'target',
        searchContent: true,
        limit: 200,
        offset: 0,
      });

      expect(result).not.toBeNull();
      // Only 100 sessions should be content-searched (default cap), even though 120 exist
      expect(mockParseJSONL).toHaveBeenCalledTimes(100);
      // All 100 searched sessions match, so total should be 100
      expect(result!.total).toBe(100);
      // Scan progress signals that 20 older sessions remain unscanned
      expect(result!.contentScan).toEqual({ scanned: 100, scannable: 120 });
    });

    it('should widen the content-search window when contentScanLimit is raised', async () => {
      const { existsSync } = await import('fs');
      vi.mocked(existsSync).mockReturnValue(true);

      // 120 sessions, none matching by metadata
      const entries = Array.from({ length: 120 }, (_, i) => ({
        sessionId: `s${i}`,
        firstPrompt: 'No match',
        messageCount: 1,
        created: '2026-01-01T00:00:00Z',
        modified: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`,
      }));

      mockFs.readFile.mockResolvedValue(JSON.stringify({ entries }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.readdir.mockResolvedValue(entries.map(e => `${e.sessionId}.jsonl`) as any);

      const mockStat = (i: number) => ({ mtimeMs: i, mtime: new Date(i), birthtime: new Date(i) });
      // Answered by file (`s<i>.jsonl` → mtime i): the index is looked at too before it is read (Story 66.3).
      const transcriptNo = (p: string) => /^s(\d+)\.jsonl$/.exec(path.basename(p))?.[1];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      mockFs.stat.mockImplementation((async (p: string) => (transcriptNo(p) !== undefined ? mockStat(Number(transcriptNo(p))) : undefined)) as any);

      const { parseJSONLFile: mockParseJSONL } = await import('../historyParser.js');
      vi.mocked(mockParseJSONL).mockResolvedValue([
        { type: 'user', message: { content: 'target keyword found' }, uuid: '1', timestamp: '2026-01-01T00:00:00Z' },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any);

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'target',
        searchContent: true,
        contentScanLimit: 200, // widened window
        limit: 200,
        offset: 0,
      });

      expect(result).not.toBeNull();
      // With the window widened to 200, all 120 unmatched sessions are scanned
      expect(mockParseJSONL).toHaveBeenCalledTimes(120);
      expect(result!.total).toBe(120);
      // Nothing left to scan → scanned equals scannable
      expect(result!.contentScan).toEqual({ scanned: 120, scannable: 120 });
    });
  });

  describe('listSessionsBySlug - content search', () => {
    it('should search JSONL content when searchContent=true', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          entries: [
            {
              sessionId: 'no-meta-match',
              firstPrompt: 'Hello world',
              messageCount: 2,
              created: '2026-01-01T00:00:00Z',
              modified: '2026-01-01T00:00:00Z',
            },
          ],
        })
      );

      // Mock parseJSONLFile for content search
      const { parseJSONLFile: mockParseJSONL } = await import('../historyParser.js');
      vi.mocked(mockParseJSONL).mockResolvedValue([
        {
          type: 'user',
          message: { content: 'How do I implement Redux in my app?' },
          uuid: '1',
          timestamp: '2026-01-01T00:00:00Z',
        },
        {
          type: 'assistant',
          message: { content: 'Here is how to set up Redux...' },
          uuid: '2',
          timestamp: '2026-01-01T00:01:00Z',
        },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any);

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'redux',
        searchContent: true,
      });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      expect(result!.sessions[0].sessionId).toBe('no-meta-match');
    });

    it('should not re-search sessions already matched by metadata', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          entries: [
            {
              sessionId: 'meta-match',
              firstPrompt: 'Redux setup guide',
              messageCount: 2,
              created: '2026-01-01T00:00:00Z',
              modified: '2026-01-01T00:00:00Z',
            },
          ],
        })
      );

      const { parseJSONLFile: mockParseJSONL } = await import('../historyParser.js');
      vi.mocked(mockParseJSONL).mockClear();

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'redux',
        searchContent: true,
      });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
      // parseJSONLFile should NOT be called for content search since metadata already matched
      expect(mockParseJSONL).not.toHaveBeenCalled();
    });

    it('should handle content with array of content blocks', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          entries: [
            {
              sessionId: 'block-session',
              firstPrompt: 'Simple prompt',
              messageCount: 1,
              created: '2026-01-01T00:00:00Z',
              modified: '2026-01-01T00:00:00Z',
            },
          ],
        })
      );

      const { parseJSONLFile: mockParseJSONL } = await import('../historyParser.js');
      vi.mocked(mockParseJSONL).mockResolvedValue([
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Here is the Kubernetes deployment config' },
              { type: 'text', text: 'And here is the service config' },
            ],
          },
          uuid: '1',
          timestamp: '2026-01-01T00:00:00Z',
        },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ] as any);

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'kubernetes',
        searchContent: true,
      });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(1);
    });

    it('should skip unparseable files during content search', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          entries: [
            {
              sessionId: 'bad-file',
              firstPrompt: 'No match here',
              messageCount: 1,
              created: '2026-01-01T00:00:00Z',
              modified: '2026-01-01T00:00:00Z',
            },
          ],
        })
      );

      const { parseJSONLFile: mockParseJSONL } = await import('../historyParser.js');
      vi.mocked(mockParseJSONL).mockRejectedValue(new Error('Parse error'));

      const result = await service.listSessionsBySlug('project-hash', {
        query: 'anything',
        searchContent: true,
      });

      expect(result).not.toBeNull();
      expect(result!.sessions).toHaveLength(0);
    });
  });
});
