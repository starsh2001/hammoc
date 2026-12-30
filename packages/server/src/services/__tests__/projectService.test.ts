/**
 * Unit Tests for ProjectService
 * [Source: Story 3.1 - Task 2]
 * [Extended: Story 3.6 - Task 2: Project creation tests]
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { projectService } from '../projectService.js';
import fs from 'fs/promises';
import * as syncFs from 'fs';
import path from 'path';
import os from 'os';

// Mock fs/promises
vi.mock('fs/promises');

// Mock fs (sync)
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(),
  };
});

// Mock child_process
vi.mock('child_process', () => ({
  execSync: vi.fn(),
  // workspaceContext (transitively imported) now uses async execFile for git.
  execFile: vi.fn((_cmd: string, _args: unknown, _opts: unknown, cb?: (e: null, o: { stdout: string }) => void) => {
    cb?.(null, { stdout: '' });
  }),
}));

const mockFs = vi.mocked(fs);
const mockSyncFs = vi.mocked(syncFs);

// True when a stat path targets any methodology marker directory (Epic 43).
// Used by fixtures that must resolve methodology 'none' — without excluding all
// markers, a stat mock that returns isDirectory=true for non-.bmad-core paths
// would let detection fall through to .grovespec/.weavedoc and mis-detect.
const isMethodologyMarker = (pathStr: string): boolean =>
  pathStr.includes('.bmad-core') ||
  pathStr.includes('.grovespec') ||
  pathStr.includes('.weavedoc');

// Mock data
const mockSessionsIndex = {
  originalPath: '/Users/test/my-project',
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
      firstPrompt: 'Fix the bug',
      messageCount: 8,
      created: '2026-01-29T14:00:00Z',
      modified: '2026-01-29T15:00:00Z',
    },
  ],
};

const mockSessionsIndex2 = {
  originalPath: '/Users/test/another-project',
  entries: [
    {
      sessionId: 'session-789',
      firstPrompt: 'Test prompt',
      messageCount: 5,
      created: '2026-01-31T10:00:00Z',
      modified: '2026-01-31T12:00:00Z',
    },
  ],
};

describe('ProjectService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The methodology copy walk resolves real paths (link containment) and
    // probes destinations with lstat. These fixtures have no links: realpath
    // is the identity, and lstat answers from the existsSync mock — with no file
    // ids (0, "a file system without ids"), so two mocked paths are never taken
    // for one entry (the home-folder check compares ids — RU-04.1 v2 verify13).
    mockFs.realpath.mockImplementation((async (p: string) => p) as never);
    mockFs.lstat.mockImplementation((async (p: string) => {
      if (mockSyncFs.existsSync(p)) return { isDirectory: () => false, isSymbolicLink: () => false, dev: 0n, ino: 0n };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }) as never);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('getClaudeProjectsDir', () => {
    it('should return correct projects directory path', () => {
      const result = projectService.getClaudeProjectsDir();
      const expected = path.join(os.homedir(), '.claude', 'projects');
      expect(result).toBe(expected);
    });
  });

  describe('scanProjects', () => {
    it('should return empty array when directory does not exist', async () => {
      mockFs.access.mockRejectedValue(new Error('ENOENT'));

      const result = await projectService.scanProjects();

      expect(result).toEqual([]);
    });

    it('should return empty array when directory is empty', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue([]);

      const result = await projectService.scanProjects();

      expect(result).toEqual([]);
    });

    it('should return project list with correct info', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['project-hash-1'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (isMethodologyMarker(pathStr)) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      expect(result[0].originalPath).toBe('/Users/test/my-project');
      expect(result[0].projectSlug).toBe('project-hash-1');
      expect(result[0].sessionCount).toBe(2);
      // Regression pin: no methodology marker → methodology 'none' AND derived isBmadProject false
      expect(result[0].methodology).toBe('none');
      expect(result[0].isBmadProject).toBe(false);
    });

    it('should detect BMad projects correctly', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['project-hash-1'] as never);
      mockFs.stat.mockImplementation(async () => {
        // .bmad-core folder exists
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      // .bmad-core present → methodology 'bmad' AND derived isBmadProject true
      expect(result[0].methodology).toBe('bmad');
      expect(result[0].isBmadProject).toBe(true);
    });

    it('should sort projects by lastModified descending', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue([
        'project-older',
        'project-newer',
      ] as never);

      let readFileCallCount = 0;
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });

      mockFs.readFile.mockImplementation(async () => {
        readFileCallCount++;
        if (readFileCallCount === 1) {
          // First project - older (modified on 2026-01-30)
          return JSON.stringify(mockSessionsIndex);
        } else {
          // Second project - newer (modified on 2026-01-31)
          return JSON.stringify(mockSessionsIndex2);
        }
      });

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(2);
      // Newer project should be first
      expect(result[0].originalPath).toBe('/Users/test/another-project');
      expect(result[1].originalPath).toBe('/Users/test/my-project');
    });

    it('should sort a project with a running stream first and refresh its timestamp', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue([
        'project-older',
        'project-newer',
      ] as never);

      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });

      let readFileCallCount = 0;
      mockFs.readFile.mockImplementation(async () => {
        readFileCallCount++;
        // project-older → modified 2026-01-30, project-newer → modified 2026-01-31
        return JSON.stringify(readFileCallCount === 1 ? mockSessionsIndex : mockSessionsIndex2);
      });

      const before = Date.now();
      const result = await projectService.scanProjects(new Set(['project-older']));

      expect(result).toHaveLength(2);
      // Streaming project ranks first despite its older on-disk timestamp
      expect(result[0].projectSlug).toBe('project-older');
      // Its displayed timestamp is live, not the stale index value
      expect(new Date(result[0].lastModified).getTime()).toBeGreaterThanOrEqual(before);
      // Idle project keeps its on-disk timestamp
      expect(result[1].originalPath).toBe('/Users/test/another-project');
    });

    it('should throw error with PERMISSION_DENIED code when permission denied', async () => {
      mockFs.access.mockResolvedValue(undefined);
      const permissionError = new Error('EACCES') as NodeJS.ErrnoException;
      permissionError.code = 'EACCES';
      mockFs.readdir.mockRejectedValue(permissionError);

      await expect(projectService.scanProjects()).rejects.toMatchObject({
        code: 'PERMISSION_DENIED',
      });
    });

    it('should skip non-directory entries', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue([
        'some-file.txt',
        'project-hash',
      ] as never);

      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        if (pathStr.includes('some-file.txt')) {
          return { isDirectory: () => false } as import('fs').Stats;
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
    });

    it('should skip projects with invalid sessions-index.json', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue([
        'valid-project',
        'invalid-project',
      ] as never);

      let readFileCallCount = 0;
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });

      mockFs.readFile.mockImplementation(async () => {
        readFileCallCount++;
        if (readFileCallCount === 1) {
          return JSON.stringify(mockSessionsIndex);
        } else {
          return 'invalid json';
        }
      });

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
    });

    it('should hide the stale hyphenless twin when the canonical directory exists', async () => {
      // Pre-1.9.1 the encoder stripped the leading hyphen from POSIX slugs, so one
      // project could split into `home-user-app` (Hammoc) + `-home-user-app` (CLI).
      const index = JSON.stringify({ originalPath: '/home/user/app', entries: [] });
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockImplementation(async (dirPath) => {
        const pathStr = dirPath.toString();
        if (pathStr.endsWith('projects')) return ['-home-user-app', 'home-user-app'] as never;
        return [] as never;
      });
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (isMethodologyMarker(pathStr)) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('sessions-index.json')) return index;
        throw { code: 'ENOENT' };
      });

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      expect(result[0].projectSlug).toBe('-home-user-app');
    });

    it('should keep a mismatched-slug project when no canonical twin exists', async () => {
      const index = JSON.stringify({ originalPath: '/home/user/app', entries: [] });
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockImplementation(async (dirPath) => {
        const pathStr = dirPath.toString();
        if (pathStr.endsWith('projects')) return ['home-user-app'] as never;
        return [] as never;
      });
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (isMethodologyMarker(pathStr)) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('sessions-index.json')) return index;
        throw { code: 'ENOENT' };
      });

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      expect(result[0].projectSlug).toBe('home-user-app');
    });

    // Story 48.3 — coexisting markers are surfaced instead of silently narrowed
    // to the first-wins winner.
    // FIXTURE TRAP: neighbouring cases in this describe do NOT build an
    // all-markers-ENOENT baseline (some let every stat succeed, some ENOENT only
    // `.bmad-core`), so they are ALREADY multi-marker fixtures. They stay green
    // because their assertions are per-field. Copying one of them to assert
    // "not multiple" would fail immediately — the single-marker case below
    // therefore starts from `isMethodologyMarker` and revives exactly one.
    it('should list every coexisting marker while methodology stays first-wins', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['project-hash-1'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        // .bmad-core + .grovespec present, .weavedoc absent.
        if (pathStr.includes('.weavedoc')) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      expect(result[0].detectedMethodologies).toEqual(['bmad', 'grovespec']);
      // The active value is unchanged by the enumeration — registration order wins.
      expect(result[0].methodology).toBe('bmad');
      expect(result[0].isBmadProject).toBe(true);
    });

    it('should omit the marker list for a normal single-marker project', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['project-hash-1'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        // Own fixture: all markers ENOENT, then exactly one revived.
        if (isMethodologyMarker(pathStr) && !pathStr.includes('.grovespec')) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      expect(result[0].methodology).toBe('grovespec');
      expect(result[0].detectedMethodologies).toBeUndefined();
    });

    // RU-04.1 #35 — an unreadable marker is not an absent one.
    it('should carry a marker it could not check instead of reading the project as plain none', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['project-hash-1'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        if (isMethodologyMarker(pathStr)) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      // The list scan keeps going (fail-open) …
      expect(result[0].methodology).toBe('none');
      // … but says which methodology folder could not be read.
      expect(result[0].unreadableMethodologyMarkers).toEqual(['bmad']);
    });

    it('should recover a project path from a later transcript when the first carries no cwd', async () => {
      // Without a sessions-index.json the project path comes from the `cwd`
      // recorded inside a transcript. Reading only the first transcript loses
      // the whole project whenever that one is empty — an aborted session, or a
      // file restored without its contents — even though an intact transcript
      // sits right next to it.
      const stale = 'aborted.jsonl';
      const intact = 'complete.jsonl';

      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockImplementation(async (dirPath) => {
        const pathStr = dirPath.toString();
        if (pathStr.endsWith('projects')) return ['project-hash'] as never;
        return [stale, intact] as never;
      });
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (isMethodologyMarker(pathStr)) throw new Error('ENOENT');
        // The transcript lacking a cwd is the newer one, so recency ordering
        // alone cannot rescue this — the scan has to keep probing.
        const mtime = pathStr.includes(stale)
          ? new Date('2026-01-31T12:00:00Z')
          : new Date('2026-01-30T12:00:00Z');
        return { isDirectory: () => true, mtime } as import('fs').Stats;
      });
      mockFs.readFile.mockRejectedValue(new Error('ENOENT')); // no sessions-index.json

      const openedFiles: string[] = [];
      mockFs.open.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        openedFiles.push(pathStr);
        const line = pathStr.includes(stale)
          ? '{"type":"summary"}\n'
          : '{"type":"user","cwd":"/Users/test/recovered"}\n';
        return {
          read: async (buffer: Buffer) => {
            const bytes = Buffer.from(line, 'utf-8');
            bytes.copy(buffer);
            return { bytesRead: bytes.length };
          },
          close: async () => undefined,
        } as never;
      });

      const result = await projectService.scanProjects();

      expect(result).toHaveLength(1);
      expect(result[0].originalPath).toBe('/Users/test/recovered');
      expect(openedFiles).toHaveLength(2); // stopped as soon as a cwd was found
    });
  });

  describe('parseSessionsIndex', () => {
    it('should parse valid sessions-index.json', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (isMethodologyMarker(pathStr)) {
          throw new Error('ENOENT');
        }
        return {
          isDirectory: () => true,
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      expect(result).not.toBeNull();
      expect(result?.originalPath).toBe('/Users/test/my-project');
      expect(result?.projectSlug).toBe('project-slug');
      expect(result?.sessionCount).toBe(2);
      // Regression pin: no marker → methodology 'none' AND derived isBmadProject false
      expect(result?.methodology).toBe('none');
      expect(result?.isBmadProject).toBe(false);
    });

    it('should return null when sessions-index.json does not exist', async () => {
      mockFs.readFile.mockRejectedValue(new Error('ENOENT'));

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      expect(result).toBeNull();
    });

    it('should return null for invalid JSON', async () => {
      mockFs.readFile.mockResolvedValue('not valid json');

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      expect(result).toBeNull();
    });

    it('should return null for missing originalPath field when no entries have projectPath', async () => {
      // When neither originalPath (legacy) nor entries[0].projectPath (current) is available
      mockFs.readFile.mockResolvedValue(JSON.stringify({ entries: [] }));

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      expect(result).toBeNull();
    });

    it('should use projectPath from first entry when originalPath is missing (current Claude Code format)', async () => {
      // Current Claude Code format: { version: 1, entries: [{ projectPath: "...", ... }] }
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          version: 1,
          entries: [
            {
              sessionId: 'session-1',
              projectPath: '/Users/test/my-project',
              firstPrompt: 'Hello',
              messageCount: 5,
              created: '2026-01-15T10:00:00Z',
              modified: '2026-01-20T14:30:00Z',
            },
          ],
        })
      );
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return {
          mtime: new Date('2026-01-30T12:00:00Z'),
          isDirectory: () => false,
        } as unknown as import('fs').Stats;
      });

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      expect(result).not.toBeNull();
      expect(result!.originalPath).toBe('/Users/test/my-project');
      expect(result!.sessionCount).toBe(1);
    });

    it('should handle empty entries array', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/Users/test/empty-project',
          entries: [],
        })
      );
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return {
          mtime: new Date('2026-01-30T12:00:00Z'),
        } as import('fs').Stats;
      });

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      expect(result).not.toBeNull();
      expect(result?.sessionCount).toBe(0);
    });

    it('should use file stat when entries have no modified dates', async () => {
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({
          originalPath: '/Users/test/project',
          entries: [{ sessionId: 'session-1' }],
        })
      );
      mockFs.stat.mockResolvedValue({
        isDirectory: () => false,
        mtime: new Date('2026-01-25T10:00:00Z'),
      } as import('fs').Stats);

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      expect(result?.lastModified).toBe('2026-01-25T10:00:00.000Z');
    });

    it('should calculate lastModified from entries with modified dates', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify(mockSessionsIndex));
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw new Error('ENOENT');
        }
        return {
          mtime: new Date('2026-01-20T12:00:00Z'),
        } as import('fs').Stats;
      });

      const result = await projectService.parseSessionsIndex('/some/path', 'project-slug');

      // Should use the most recent entry modified date (2026-01-30T11:30:00Z)
      expect(result?.lastModified).toBe('2026-01-30T11:30:00.000Z');
    });
  });

  describe('checkBmadProject', () => {
    it('should return true when .bmad-core folder exists', async () => {
      mockFs.stat.mockResolvedValue({
        isDirectory: () => true,
      } as import('fs').Stats);

      const result = await projectService.checkBmadProject('/Users/test/project');

      expect(result).toBe(true);
      expect(mockFs.stat).toHaveBeenCalledWith(
        path.join('/Users/test/project', '.bmad-core')
      );
    });

    it('should return false when .bmad-core folder does not exist', async () => {
      mockFs.stat.mockRejectedValue(new Error('ENOENT'));

      const result = await projectService.checkBmadProject('/Users/test/project');

      expect(result).toBe(false);
    });

    it('should return false when .bmad-core is a file, not a directory', async () => {
      mockFs.stat.mockResolvedValue({
        isDirectory: () => false,
      } as import('fs').Stats);

      const result = await projectService.checkBmadProject('/Users/test/project');

      expect(result).toBe(false);
    });
  });

  // Story 3.6 - Task 2: Project Creation Tests
  describe('validatePath', () => {
    it('should return valid=true for existing directory', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core') || pathStr.includes('.claude')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });

      const result = await projectService.validatePath('/Users/test/project');

      expect(result.valid).toBe(true);
      expect(result.exists).toBe(true);
      expect(result.isProject).toBe(false);
    });

    it('should return valid=true for non-existent path (will be created)', async () => {
      mockFs.stat.mockRejectedValue({ code: 'ENOENT' });

      const result = await projectService.validatePath('/non/existent/path');

      expect(result.valid).toBe(true);
      expect(result.exists).toBe(false);
    });

    it('should return valid=false for relative paths', async () => {
      const result = await projectService.validatePath('../relative/path');

      expect(result.valid).toBe(false);
      expect(result.errorCode).toBe('INVALID_PATH_FORMAT');
    });

    it('should return valid=false for path traversal attempts', async () => {
      const result = await projectService.validatePath('/home/user/../../../etc/passwd');

      expect(result.valid).toBe(false);
    });

    it('should return valid=false for paths with null bytes', async () => {
      const result = await projectService.validatePath('/home/user/\0project');

      expect(result.valid).toBe(false);
    });

    it('should return valid=false when path is a file, not directory', async () => {
      mockFs.stat.mockResolvedValue({
        isDirectory: () => false,
      } as import('fs').Stats);

      const result = await projectService.validatePath('/Users/test/file.txt');

      expect(result.valid).toBe(false);
      expect(result.exists).toBe(true);
      // RU-09.1.1 v2 #79: the reason travels as a code, told in the user's language by REST / MCP.
      expect(result.errorCode).toBe('PATH_IS_FILE');
    });

    it('should detect existing project and return projectSlug', async () => {
      // Mock project directory exists with a matching project
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['existing-slug'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/my-project', entries: [] })
      );

      const result = await projectService.validatePath('/Users/test/my-project');

      expect(result.valid).toBe(true);
      expect(result.isProject).toBe(true);
      expect(result.projectSlug).toBe('existing-slug');
    });

    // Story 48.2 — the response carries the methodology already applied to the
    // directory, so a newly added path can keep following it.
    // FIXTURE TRAP: the cases above do NOT use `isMethodologyMarker`; they only
    // ENOENT `.bmad-core`, so `.grovespec` stats successfully and they now
    // detect grovespec. They stay green because their assertions are per-field.
    // Any case asserting "nothing detected" must therefore build its own
    // all-markers-ENOENT fixture instead of copying a neighbour's.
    it('should carry the detected methodology for a directory with a marker', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        // Only .grovespec exists among the markers.
        if (
          pathStr.includes('.bmad-core') ||
          pathStr.includes('.weavedoc') ||
          pathStr.includes('.claude')
        ) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });

      const result = await projectService.validatePath('/Users/test/grove-project');

      expect(result.valid).toBe(true);
      expect(result.detectedMethodology).toBe('grovespec');
    });

    it('should omit the detected methodology when no marker exists', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (isMethodologyMarker(pathStr) || pathStr.includes('.claude')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });

      const result = await projectService.validatePath('/Users/test/plain-project');

      expect(result.valid).toBe(true);
      expect(result.exists).toBe(true);
      expect(result.detectedMethodology).toBeUndefined();
    });

    it('should carry the detected methodology alongside an already-registered project', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['existing-slug'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        // Only .bmad-core exists among the markers.
        if (pathStr.includes('.grovespec') || pathStr.includes('.weavedoc')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/my-project', entries: [] })
      );

      const result = await projectService.validatePath('/Users/test/my-project');

      expect(result.isProject).toBe(true);
      expect(result.projectSlug).toBe('existing-slug');
      expect(result.detectedMethodology).toBe('bmad');
    });

    it('should omit the detected methodology for a non-existent path', async () => {
      mockFs.stat.mockRejectedValue({ code: 'ENOENT' });

      const result = await projectService.validatePath('/non/existent/path');

      expect(result.exists).toBe(false);
      expect(result.detectedMethodology).toBeUndefined();
    });

    // Story 48.3 — the plural field rides alongside the 48.2 singular one, and
    // both come from ONE enumeration so they can never disagree.
    it('should carry every coexisting marker with the singular field as its first element', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        // .grovespec + .weavedoc coexist; .bmad-core absent.
        if (pathStr.includes('.bmad-core') || pathStr.includes('.claude')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });

      const result = await projectService.validatePath('/Users/test/mixed-project');

      expect(result.valid).toBe(true);
      expect(result.detectedMethodologies).toEqual(['grovespec', 'weavedoc']);
      // Regression pin for the shared-enumeration contract.
      expect(result.detectedMethodology).toBe(result.detectedMethodologies![0]);
    });

    it('should omit the marker list when only one marker exists', async () => {
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        // Own fixture: all markers ENOENT, then exactly one revived.
        if (
          (isMethodologyMarker(pathStr) && !pathStr.includes('.weavedoc')) ||
          pathStr.includes('.claude')
        ) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });

      const result = await projectService.validatePath('/Users/test/weave-project');

      expect(result.detectedMethodology).toBe('weavedoc');
      expect(result.detectedMethodologies).toBeUndefined();
    });
  });

  describe('findProjectByPath', () => {
    it('should find project by original path', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['project-hash'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/project', entries: [] })
      );

      const result = await projectService.findProjectByPath('/Users/test/project');

      expect(result).not.toBeNull();
      expect(result?.projectSlug).toBe('project-hash');
    });

    it('should return null when project not found', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['project-hash'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/other-project', entries: [] })
      );

      const result = await projectService.findProjectByPath('/Users/test/project');

      expect(result).toBeNull();
    });
  });

  describe('createProject', () => {
    it('should create new project with BMad setup', async () => {
      // Track state changes
      let projectCreated = false;

      // Mock access - projects dir exists
      mockFs.access.mockResolvedValue(undefined);

      // Mock stat for validation and project scanning
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });

      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.writeFile.mockImplementation(async () => {
        projectCreated = true;
        return undefined;
      });
      mockSyncFs.existsSync.mockReturnValue(false);

      mockFs.copyFile.mockResolvedValue(undefined);

      // Mock readdir to handle both project scanning (strings) and template copying (withFileTypes)
      let withFileTypesCallCount = 0;
      mockFs.readdir.mockImplementation(async (...args: unknown[]) => {
        const opts = args[1] as { withFileTypes?: boolean } | undefined;
        if (opts?.withFileTypes) {
          withFileTypesCallCount++;
          // First call: return a file entry; subsequent calls: empty (stop recursion)
          if (withFileTypesCallCount === 1) {
            return [
              { name: 'core-config.yaml', isDirectory: () => false },
            ] as never;
          }
          return [] as never;
        }
        if (projectCreated) {
          return ['new-hash'] as never;
        }
        return [] as never;
      });

      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/new-project', entries: [] })
      );

      const result = await projectService.createProject({
        path: '/Users/test/new-project',
        setupBmad: true,
      });

      expect(result.isExisting).toBe(false);
      expect(result.project).toBeDefined();
      // Verify BMad setup was called (mkdir called for .bmad-core directories)
      expect(mockFs.mkdir).toHaveBeenCalled();
    });

    it('should return existing project without error', async () => {
      // Mock existing project found
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['existing-slug'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/existing-project', entries: [] })
      );

      const result = await projectService.createProject({
        path: '/Users/test/existing-project',
        setupBmad: true,
      });

      expect(result.isExisting).toBe(true);
      expect(result.project.projectSlug).toBe('existing-slug');
    });

    it('should throw error for invalid path', async () => {
      await expect(
        projectService.createProject({
          path: '../invalid/path',
          setupBmad: false,
        })
      ).rejects.toThrow();
    });
  });

  describe('setupBmadCore', () => {
    it('should throw error when version template not found', async () => {
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });

      // setupBmadCore is now a thin @deprecated alias of installMethodology, so
      // the not-found message generalized from "BMad 버전 …" to "방법론 버전 …" (43.4).
      await expect(
        projectService.setupBmadCore('/Users/test/project', '9.99.99')
      ).rejects.toThrow('방법론 버전 9.99.99을 찾을 수 없습니다.');
    });

    it('should recursively copy template when version exists', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.copyFile.mockResolvedValue(undefined);
      mockSyncFs.existsSync.mockReturnValue(false);

      // Bare readdir = bundle version enumeration (membership guard); readdir
      // with options = the copy walk's withFileTypes listing.
      mockFs.readdir.mockImplementation(async (_dir, opts) =>
        (opts ? [{ name: 'core-config.yaml', isDirectory: () => false }] : ['4.44.3']) as never,
      );
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      await projectService.setupBmadCore('/Users/test/project', '4.44.3');

      // Should create destination directory
      expect(mockFs.mkdir).toHaveBeenCalled();
      // Should copy files
      expect(mockFs.copyFile).toHaveBeenCalled();
    });

    it('should not overwrite existing files', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.copyFile.mockResolvedValue(undefined);
      // existsSync returns true = file already exists
      mockSyncFs.existsSync.mockReturnValue(true);

      mockFs.readdir.mockImplementation(async (_dir, opts) =>
        (opts ? [{ name: 'core-config.yaml', isDirectory: () => false }] : ['4.44.3']) as never,
      );
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      await projectService.setupBmadCore('/Users/test/project', '4.44.3');

      // Should NOT copy file if it already exists
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });
  });

  // Story 43.4 - methodology-agnostic install layer
  describe('getMethodologyVersions', () => {
    it('lists bmad bundle versions sorted descending', async () => {
      mockFs.readdir.mockImplementation(async (dir) => {
        if (dir.toString().includes('bmad-method')) {
          return ['4.42.1', '4.44.3', '4.43.0'] as never;
        }
        return [] as never;
      });
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      const versions = await projectService.getMethodologyVersions('bmad');
      expect(versions).toEqual(['4.44.3', '4.43.0', '4.42.1']);
    });

    // Story 48.1 - weavedoc ships date-based versions, so ordering can no longer
    // assume semver. The old comparator parsed '2026-08-08' as NaN and let
    // `NaN || 0` swallow it, ranking the trailing counter instead of the date.
    it('orders date-based versions latest-first, numerically within a run', async () => {
      mockFs.readdir.mockImplementation(async (dir) => {
        if (dir.toString().includes('weavedoc')) {
          return ['2026-08-08.37', '2026-09-01.12', '2026-08-08.5'] as never;
        }
        return [] as never;
      });
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      // '.5' must land behind '.37' — a plain string compare would flip them.
      expect(await projectService.getMethodologyVersions('weavedoc')).toEqual([
        '2026-09-01.12',
        '2026-08-08.37',
        '2026-08-08.5',
      ]);
    });

    // Determinism pin, not a real-world layout: bundle dirs are per-methodology,
    // so semver and date versions never share one list. If this expectation has
    // to change to go green, the comparator drifted from run-wise comparison.
    it('orders a mixed semver/date list deterministically by leading numeric run', async () => {
      mockFs.readdir.mockImplementation(async (dir) => {
        if (dir.toString().includes('bmad-method')) {
          return ['4.44.3', '2026-08-08.37', '4.42.1', '2026-09-01.12'] as never;
        }
        return [] as never;
      });
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      expect(await projectService.getMethodologyVersions('bmad')).toEqual([
        '2026-09-01.12',
        '2026-08-08.37',
        '4.44.3',
        '4.42.1',
      ]);
    });

    it('returns [] for none without touching the filesystem (no bundle dir)', async () => {
      const versions = await projectService.getMethodologyVersions('none');
      expect(versions).toEqual([]);
      expect(mockFs.readdir).not.toHaveBeenCalled();
    });

    it('returns [] for a methodology whose bundle directory is absent or unreadable', async () => {
      mockFs.readdir.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      expect(await projectService.getMethodologyVersions('grovespec')).toEqual([]);
    });

    it('getBmadVersions alias mirrors getMethodologyVersions(bmad) (regression pin)', async () => {
      mockFs.readdir.mockImplementation(async (dir) => {
        if (dir.toString().includes('bmad-method')) return ['4.44.3'] as never;
        return [] as never;
      });
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      const viaAlias = await projectService.getBmadVersions();
      const viaGeneral = await projectService.getMethodologyVersions('bmad');
      expect(viaAlias).toEqual(viaGeneral);
      expect(viaAlias).toEqual(['4.44.3']);
    });
  });

  describe('listInstallableMethodologies', () => {
    it('returns only methodologies with a real bundle by walking the registry', async () => {
      // The mock gives bmad-method versions and makes every other bundle dir
      // absent, so this pins the "skip methodologies without a bundle" branch.
      mockFs.readdir.mockImplementation(async (dir) => {
        if (dir.toString().includes('bmad-method')) return ['4.44.3'] as never;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      const bundles = await projectService.listInstallableMethodologies();
      expect(bundles).toEqual([{ methodology: 'bmad', versions: ['4.44.3'] }]);
      // Non-methodology resources (internals/manual) can NEVER appear — the walk
      // is over the registry, not a readdir of resources/.
      expect(bundles.some((b) => (b.methodology as string) === 'internals')).toBe(false);
      expect(bundles.some((b) => (b.methodology as string) === 'manual')).toBe(false);
    });
  });

  describe('installMethodology', () => {
    it('copies the resolved bundle template into the project', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.copyFile.mockResolvedValue(undefined);
      mockSyncFs.existsSync.mockReturnValue(false);
      mockFs.readdir.mockImplementation(async (_dir, opts) =>
        (opts ? [{ name: 'core-config.yaml', isDirectory: () => false }] : ['4.44.3']) as never,
      );
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      await projectService.installMethodology('/Users/test/project', 'bmad', '4.44.3');

      // Version resolved against …/resources/bmad-method (marker ≠ bundleDir
      // asymmetry) via the enumerated version list, not a bare fs.access.
      expect(mockFs.readdir).toHaveBeenCalledWith(expect.stringContaining('bmad-method'));
      expect(mockFs.mkdir).toHaveBeenCalled();
      expect(mockFs.copyFile).toHaveBeenCalled();
    });

    it('throws METHODOLOGY_SETUP_FAILED when the version bundle is absent', async () => {
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });
      await expect(
        projectService.installMethodology('/Users/test/project', 'bmad', '9.99.99'),
      ).rejects.toMatchObject({ code: 'METHODOLOGY_SETUP_FAILED' });
    });

    it('rejects a path-traversal version even when the joined path EXISTS (membership guard)', async () => {
      // fs.access resolving means `resources/bmad-method/<version>` "exists" —
      // e.g. version '..' resolves to resources/ itself. The membership guard
      // must reject it anyway, or the copy would exfiltrate arbitrary readable
      // directories into the project.
      mockFs.access.mockResolvedValue(undefined);
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.copyFile.mockResolvedValue(undefined);
      mockFs.readdir.mockImplementation(async (_dir, opts) => (opts ? [] : ['4.44.3']) as never);
      mockFs.stat.mockResolvedValue({ isDirectory: () => true } as import('fs').Stats);

      for (const version of ['..', '../internals', '../../src', 'C:\\evil']) {
        await expect(
          projectService.installMethodology('/Users/test/project', 'bmad', version),
        ).rejects.toMatchObject({ code: 'METHODOLOGY_SETUP_FAILED' });
      }
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('throws METHODOLOGY_SETUP_FAILED for a methodology with no bundle dir (none)', async () => {
      await expect(
        projectService.installMethodology('/Users/test/project', 'none', '1.0.0'),
      ).rejects.toMatchObject({ code: 'METHODOLOGY_SETUP_FAILED' });
    });
  });

  describe('installMethodologyForProject', () => {
    // Copy-stage readdir (withFileTypes) + version-enumeration readdir (plain) share
    // one mock; branch on the withFileTypes option.
    function primeInstall(originalPath: string, markersPresent: boolean) {
      mockFs.readFile.mockImplementation(async (filePath) => {
        // No fixture here has a GroveSpec installed, so its VERSION file is absent.
        if (/[\\/]\.grovespec[\\/]VERSION$/.test(filePath.toString())) throw { code: 'ENOENT' };
        return JSON.stringify({ originalPath, entries: [] });
      });
      mockFs.stat.mockImplementation(async (p) => {
        const s = p.toString();
        if (isMethodologyMarker(s)) {
          // Markers exist when pre-seeded OR once the bundle copy ran — mirrors
          // the real install so the post-install re-detection (DTO disk truth)
          // sees the marker it just copied.
          if (markersPresent || mockFs.copyFile.mock.calls.length > 0) {
            return { isDirectory: () => true } as import('fs').Stats;
          }
          throw { code: 'ENOENT' };
        }
        return { isDirectory: () => true, mtime: new Date() } as import('fs').Stats;
      });
      mockFs.readdir.mockImplementation(async (dir, opts) => {
        if ((opts as { withFileTypes?: boolean })?.withFileTypes) {
          return [{ name: 'core-config.yaml', isDirectory: () => false }] as never;
        }
        if (dir.toString().includes('bmad-method')) return ['4.44.3'] as never;
        return [] as never;
      });
      mockFs.access.mockResolvedValue(undefined);
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.copyFile.mockResolvedValue(undefined);
      mockSyncFs.existsSync.mockReturnValue(false);
    }

    it('installs into a project with no active methodology and returns a coherent DTO', async () => {
      primeInstall('/Users/test/plain-project', false);

      const result = await projectService.installMethodologyForProject('my-slug', 'bmad');

      expect(result.methodology).toBe('bmad');
      expect(result.installedVersion).toBe('4.44.3');
      // DTO coherence (43.1 invariant): methodology + derived isBmadProject move together
      expect(result.project.methodology).toBe('bmad');
      expect(result.project.isBmadProject).toBe(true);
      expect(mockFs.copyFile).toHaveBeenCalled();
    });

    it('resolves an explicit version (validated against the enumerated bundle list)', async () => {
      primeInstall('/Users/test/plain-project', false);

      const result = await projectService.installMethodologyForProject('my-slug', 'bmad', '4.44.3');
      expect(result.installedVersion).toBe('4.44.3');
    });

    it('rejects an explicit version that is not a real bundle (NO_METHODOLOGY_VERSION, fail-fast)', async () => {
      primeInstall('/Users/test/plain-project', false);

      await expect(
        projectService.installMethodologyForProject('my-slug', 'bmad', '../internals'),
      ).rejects.toMatchObject({ code: 'NO_METHODOLOGY_VERSION' });
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('guard is methodology-agnostic: blocks install when ANY methodology is present (no force)', async () => {
      // Markers present → detectMethodology non-none → even a different methodology is refused
      primeInstall('/Users/test/bmad-project', true);

      await expect(
        projectService.installMethodologyForProject('my-slug', 'grovespec'),
      ).rejects.toMatchObject({ code: 'ALREADY_INSTALLED' });
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('force overrides the single-active guard', async () => {
      primeInstall('/Users/test/bmad-project', true);

      const result = await projectService.installMethodologyForProject('my-slug', 'bmad', '4.44.3', true);
      expect(result.installedVersion).toBe('4.44.3');
      expect(mockFs.copyFile).toHaveBeenCalled();
    });

    it('force cross-methodology install returns DISK truth in the DTO (higher-precedence marker wins)', async () => {
      // bmad marker pre-seeded; force-install grovespec on top. Registry-order
      // detection still reports bmad afterwards, and the DTO must carry that
      // disk truth (install-side mirror of transition step 4.5) while
      // `methodology` echoes what was installed.
      primeInstall('/Users/test/bmad-project', true);
      mockFs.readdir.mockImplementation(async (dir, opts) => {
        if ((opts as { withFileTypes?: boolean })?.withFileTypes) {
          return [{ name: 'skill.md', isDirectory: () => false }] as never;
        }
        const s = dir.toString();
        if (s.includes('bmad-method') || s.includes('grovespec')) return ['1.0.0'] as never;
        return [] as never;
      });

      const result = await projectService.installMethodologyForProject(
        'my-slug',
        'grovespec',
        '1.0.0',
        true,
      );
      expect(result.methodology).toBe('grovespec');
      expect(result.installedVersion).toBe('1.0.0');
      expect(result.project.methodology).toBe('bmad');
      expect(result.project.isBmadProject).toBe(true);
    });

    it('throws PROJECT_NOT_FOUND when the slug does not resolve', async () => {
      mockFs.readFile.mockRejectedValue({ code: 'ENOENT' });
      await expect(
        projectService.installMethodologyForProject('missing-slug', 'bmad'),
      ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
    });

    it('throws NO_METHODOLOGY_VERSION when no version resolves for the methodology', async () => {
      mockFs.readFile.mockResolvedValue(JSON.stringify({ originalPath: '/Users/test/plain', entries: [] }));
      mockFs.stat.mockImplementation(async (p) => {
        if (isMethodologyMarker(p.toString())) throw { code: 'ENOENT' };
        return { isDirectory: () => true, mtime: new Date() } as import('fs').Stats;
      });
      // grovespec bundle dir absent → getMethodologyVersions('grovespec') = []
      mockFs.readdir.mockRejectedValue({ code: 'ENOENT' });

      await expect(
        projectService.installMethodologyForProject('my-slug', 'grovespec'),
      ).rejects.toMatchObject({ code: 'NO_METHODOLOGY_VERSION' });
    });

    it('setupBmadForProject alias translates ALREADY_INSTALLED to legacy ALREADY_BMAD (regression pin)', async () => {
      primeInstall('/Users/test/bmad-project', true);

      await expect(
        projectService.setupBmadForProject('my-slug'),
      ).rejects.toMatchObject({ code: 'ALREADY_BMAD' });
    });

    it('clears a stale methodologyOverride after install (same rule as transition step 4)', async () => {
      primeInstall('/Users/test/plain-project', false);
      // settings.json carries a forced-none override; sessions-index keeps its shape.
      mockFs.readFile.mockImplementation(async (p) =>
        p.toString().includes('settings.json')
          ? JSON.stringify({ methodologyOverride: 'none' })
          : JSON.stringify({ originalPath: '/Users/test/plain-project', entries: [] }),
      );
      mockFs.writeFile.mockResolvedValue(undefined);

      await projectService.installMethodologyForProject('my-slug', 'bmad');

      // The override key is DELETED (null-write) so the fresh marker wins the next scan.
      const settingsWrite = mockFs.writeFile.mock.calls.find((c) =>
        c[0].toString().includes('settings.json'),
      );
      expect(settingsWrite).toBeDefined();
      expect(settingsWrite![1]).not.toContain('methodologyOverride');
    });

    it('does NOT write settings when the project has no override (write-gate)', async () => {
      primeInstall('/Users/test/plain-project', false);
      mockFs.writeFile.mockResolvedValue(undefined);

      await projectService.installMethodologyForProject('my-slug', 'bmad');

      const settingsWrite = mockFs.writeFile.mock.calls.find((c) =>
        c[0].toString().includes('settings.json'),
      );
      expect(settingsWrite).toBeUndefined();
    });
  });

  describe('createProject methodology precedence (Story 43.4)', () => {
    // Project creatable, bmad-method has one version, copy succeeds.
    function primeCreate() {
      let projectCreated = false;
      mockFs.access.mockResolvedValue(undefined);
      mockFs.stat.mockImplementation(async (p) => {
        if (isMethodologyMarker(p.toString())) throw { code: 'ENOENT' };
        return { isDirectory: () => true, mtime: new Date() } as import('fs').Stats;
      });
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.writeFile.mockImplementation(async () => {
        projectCreated = true;
        return undefined;
      });
      mockFs.copyFile.mockResolvedValue(undefined);
      mockSyncFs.existsSync.mockReturnValue(false);
      let wft = 0;
      mockFs.readdir.mockImplementation(async (dir, opts) => {
        if ((opts as { withFileTypes?: boolean })?.withFileTypes) {
          // The slug collision check lists the Claude projects root (RU-09.1.1 v2 #5).
          if (dir.toString() === projectService.getClaudeProjectsDir()) return [] as never;
          wft++;
          return wft === 1
            ? ([{ name: 'core-config.yaml', isDirectory: () => false }] as never)
            : ([] as never);
        }
        const s = dir.toString();
        if (s.includes('bmad-method')) return ['4.44.3'] as never;
        if (projectCreated) return ['new-hash'] as never;
        return [] as never;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/new-project', entries: [] }),
      );
    }

    it('installs nothing when neither methodology nor setupBmad is given (RU-09.1.1 v2 #83 — Story 65.7 Q50)', async () => {
      primeCreate();
      const result = await projectService.createProject({ path: '/Users/test/new-project' });
      // Silence picks no methodology: an API or Hami caller that left both fields out
      // used to get BMad written into the folder.
      expect(result.isExisting).toBe(false);
      expect(result.bmadSetupErrorCode).toBeUndefined();
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('a lone legacy bmadVersion names a version, not an install (RU-09.1.1 v2 #83)', async () => {
      primeCreate();
      await projectService.createProject({ path: '/Users/test/new-project', bmadVersion: '4.44.3' });
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('installs bmad for an explicit legacy setupBmad: true (old callers keep what they asked for)', async () => {
      primeCreate();
      const result = await projectService.createProject({ path: '/Users/test/new-project', setupBmad: true });
      expect(result.isExisting).toBe(false);
      expect(result.bmadSetupError).toBeUndefined();
      expect(mockFs.copyFile).toHaveBeenCalled();
    });

    it('installs nothing when methodology is explicit none (undefined ≠ none)', async () => {
      primeCreate();
      await projectService.createProject({ path: '/Users/test/new-project', methodology: 'none' });
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('Story 61.4 (AC 8): a new project gets no tool-bundle value — it follows the global default', async () => {
      primeCreate();
      await projectService.createProject({ path: '/Users/test/new-project' });
      const written = mockFs.writeFile.mock.calls.map(([, data]) => String(data));
      expect(written.some((d) => d.includes('hammocToolsOverride'))).toBe(false);
    });

    it('installs nothing when legacy setupBmad is false and no methodology given', async () => {
      primeCreate();
      await projectService.createProject({ path: '/Users/test/new-project', setupBmad: false });
      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('methodology wins over legacy setupBmad (methodology bmad + setupBmad false → installs)', async () => {
      primeCreate();
      await projectService.createProject({
        path: '/Users/test/new-project',
        methodology: 'bmad',
        setupBmad: false,
      });
      expect(mockFs.copyFile).toHaveBeenCalled();
    });
  });

  describe('createProject detection guard (Story 48.2)', () => {
    // Same fixture as `primeCreate` above, except ONE methodology marker may
    // exist on disk — the situation the guard is about. `primeCreate` itself is
    // left untouched: it is the regression pin for the no-marker path.
    function primeCreateWithMarker(marker: string | null) {
      let projectCreated = false;
      mockFs.access.mockResolvedValue(undefined);
      mockFs.stat.mockImplementation(async (p) => {
        const s = p.toString();
        if (isMethodologyMarker(s) && !(marker && s.includes(marker))) throw { code: 'ENOENT' };
        return { isDirectory: () => true, mtime: new Date() } as import('fs').Stats;
      });
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.writeFile.mockImplementation(async () => {
        projectCreated = true;
        return undefined;
      });
      mockFs.copyFile.mockResolvedValue(undefined);
      mockSyncFs.existsSync.mockReturnValue(false);
      let wft = 0;
      mockFs.readdir.mockImplementation(async (dir, opts) => {
        if ((opts as { withFileTypes?: boolean })?.withFileTypes) {
          // The slug collision check lists the Claude projects root (RU-09.1.1 v2 #5).
          if (dir.toString() === projectService.getClaudeProjectsDir()) return [] as never;
          wft++;
          return wft === 1
            ? ([{ name: 'core-config.yaml', isDirectory: () => false }] as never)
            : ([] as never);
        }
        const s = dir.toString();
        if (s.includes('bmad-method')) return ['4.44.3'] as never;
        if (projectCreated) return ['new-hash'] as never;
        return [] as never;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/new-project', entries: [] }),
      );
    }

    it('skips the install when the directory already follows a DIFFERENT methodology', async () => {
      primeCreateWithMarker('.grovespec');

      const result = await projectService.createProject({
        path: '/Users/test/new-project',
        methodology: 'bmad',
      });

      // No cross-contamination: .bmad-core is never poured onto a .grovespec tree.
      expect(mockFs.copyFile).not.toHaveBeenCalled();
      // The request is NOT rejected — registering the project is the main job.
      expect(result.isExisting).toBe(false);
      expect(result.project).toBeDefined();
      // A deliberate skip is not a failure: it must not leak through the
      // channel the client renders as "created, but the setup failed".
      expect(result.bmadSetupErrorCode).toBeUndefined();
    });

    it('skips the install when the SAME methodology is already applied (no re-copy)', async () => {
      primeCreateWithMarker('.grovespec');

      await projectService.createProject({
        path: '/Users/test/new-project',
        methodology: 'grovespec',
      });

      expect(mockFs.copyFile).not.toHaveBeenCalled();
    });

    it('still installs when no marker exists (regression pin for the normal path)', async () => {
      primeCreateWithMarker(null);

      await projectService.createProject({
        path: '/Users/test/new-project',
        methodology: 'bmad',
      });

      expect(mockFs.copyFile).toHaveBeenCalled();
    });
  });

  describe('initializeClaudeProject', () => {
    it('should return existing project slug if found', async () => {
      mockFs.access.mockResolvedValue(undefined);
      mockFs.readdir.mockResolvedValue(['existing-slug'] as never);
      mockFs.stat.mockImplementation(async (filePath) => {
        const pathStr = filePath.toString();
        if (pathStr.includes('.bmad-core')) {
          throw { code: 'ENOENT' };
        }
        return {
          isDirectory: () => true,
          mtime: new Date(),
        } as import('fs').Stats;
      });
      mockFs.readFile.mockResolvedValue(
        JSON.stringify({ originalPath: '/Users/test/project', entries: [] })
      );

      const result = await projectService.initializeClaudeProject('/Users/test/project');

      expect(result).toBe('existing-slug');
    });

    it('should create new project with path-encoded slug when CLI unavailable', async () => {
      // Mock no existing project
      mockFs.access.mockRejectedValue({ code: 'ENOENT' });
      mockFs.mkdir.mockResolvedValue(undefined);
      mockFs.writeFile.mockResolvedValue(undefined);
      mockSyncFs.existsSync.mockReturnValue(false);

      // Mock CLI failure
      const childProcess = await import('child_process');
      vi.mocked(childProcess.execSync).mockImplementation(() => {
        throw new Error('CLI not found');
      });

      // After creation, scanProjects finds new project
      let scanCount = 0;
      mockFs.readdir.mockImplementation(async () => {
        scanCount++;
        if (scanCount <= 2) return [];
        return ['new-hash'] as never;
      });

      const result = await projectService.initializeClaudeProject('/Users/test/new-project');

      // Should return path-encoded slug (same format as Claude Code,
      // leading hyphen from the leading / included)
      expect(result).toBe('-Users-test-new-project');
      expect(mockFs.mkdir).toHaveBeenCalled();
      expect(mockFs.writeFile).toHaveBeenCalled();
    });
  });
});
