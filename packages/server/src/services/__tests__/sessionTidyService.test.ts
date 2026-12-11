/**
 * Story 61.5: the session-list cores the REST controller and the session-tidy tools share —
 * the delete order (release resident engine → delete → drop unread marks), mark-all-read's
 * broadcast, the provider-routed export, and the name normalization.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];

vi.mock('../../handlers/websocket.js', () => ({
  evictResidentEngine: vi.fn(async (id: string) => { calls.push(`evict:${id}`); }),
  broadcastSessionsRead: vi.fn((slug: string, ids: string[]) => { calls.push(`broadcast:${slug}:${ids.join(',')}`); }),
  getIO: vi.fn(() => ({
    to: (room: string) => ({ emit: (event: string, data: unknown) => { calls.push(`emit:${room}:${event}:${JSON.stringify(data)}`); } }),
  })),
  triggerDashboardStatusChange: vi.fn((slug: string) => { calls.push(`dashboard:${slug}`); }),
  forgetChainFailures: vi.fn(async (id: string) => { calls.push(`chainFailures:${id}`); }),
  closeDeletedSessionViews: vi.fn((ids: string[]) => { calls.push(`closeViews:${ids.join(",")}`); }),
}));
vi.mock('../lastTurnErrorStore.js', () => ({
  lastTurnErrorStore: { forget: vi.fn(async (id: string) => { calls.push(`lastError:${id}`); }) },
}));
vi.mock('../humanConfirmationService.js', () => ({
  humanConfirmationLedger: { forgetDeleted: vi.fn((c: { sessionIds: string[] }) => { calls.push(`cards:${c.sessionIds.join(',')}`); }) },
}));
vi.mock('../sessionHandoffStore.js', () => ({
  sessionHandoffStore: { forget: vi.fn(async (id: string) => { calls.push(`handoffs:${id}`); }) },
}));
vi.mock('../sessionService.js', () => ({
  sessionService: {
    deleteSession: vi.fn(async (_slug: string, id: string) => { calls.push(`delete:${id}`); }),
    // The last one fails.
    deleteSessions: vi.fn(async (_slug: string, ids: string[]) => { calls.push(`deleteMany:${ids.join(',')}`); return { deleted: ids.length - 1, failed: 1, deletedIds: ids.slice(0, -1) }; }),
    getSessionProvider: vi.fn(async () => 'claude'),
    cleanupPhantomSessions: vi.fn(async () => ['ghost']),
  },
}));
vi.mock('../projectService.js', () => ({
  projectService: {
    setSessionUnread: vi.fn(async (_slug: string, id: string) => { calls.push(`unread:${id}`); }),
    clearAllUnreadSessions: vi.fn(async () => ['a', 'b']),
    readSessionNamesBySlug: vi.fn(async () => ({ s1: 'Login bug' })),
    updateSessionName: vi.fn(async (_slug: string, id: string, name: string | null) => { calls.push(`name:${id}:${name}`); return name; }),
    updateSessionPin: vi.fn(async (_slug: string, id: string, pinned: boolean) => { calls.push(`pin:${id}:${pinned}`); return pinned; }),
    forgetSessionRecords: vi.fn(async (_slug: string, ids: string[]) => { calls.push(`records:${ids.join(',')}`); }),
  },
}));
const cancelSchedules = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('../promptScheduleService.js', () => ({ promptScheduleService: { cancelForDeletedTarget: cancelSchedules } }));
vi.mock('../sessionExportService.js', () => ({
  exportSessionToMarkdown: vi.fn(async (_slug: string, id: string) => (id === 'missing' ? null : `claude:${id}`)),
  exportCodexSessionToMarkdown: vi.fn(async (_slug: string, id: string) => `codex:${id}`),
}));

import {
  cleanupPhantomSessionsWithCleanup,
  deleteSessionWithCleanup,
  deleteSessionsWithCleanup,
  exportSessionMarkdown,
  markAllSessionsRead,
  normalizeSessionName,
  pinSession,
  renameSession,
} from '../sessionTidyService.js';
import { sessionService } from '../sessionService.js';
import { exportSessionToMarkdown, exportCodexSessionToMarkdown } from '../sessionExportService.js';

beforeEach(() => {
  calls.length = 0;
});

describe('sessionTidyService', () => {
  it('deleteSessionsWithCleanup: evicts every engine first, deletes, then drops the unread marks of the deleted ones only (RU-09.1.2 v2 #18); returns the counts', async () => {
    const result = await deleteSessionsWithCleanup('p', ['x', 'y']);
    expect(result).toEqual({ deleted: 1, failed: 1 });
    // y's delete failed: it is still there, still unread.
    expect(calls).toEqual(['evict:x', 'evict:y', 'deleteMany:x,y', 'unread:x', 'closeViews:x', 'cards:x', 'chainFailures:x', 'lastError:x', 'handoffs:x', 'records:x', 'emit:project:p:session:list-change:{"projectSlug":"p"}', 'dashboard:p']);
  });

  it('deleteSessionsWithCleanup: the caller judgment runs again before each release and is handed to the delete (RU-05.3 v2 #6)', async () => {
    const busy = new Set<string>();
    // A turn starts in y while x's engine is being released.
    const stillDeletable = vi.fn((id: string) => { if (calls.includes('evict:x')) busy.add('y'); return !busy.has(id); });
    vi.mocked(sessionService.deleteSessions).mockImplementationOnce(async (_slug, ids, judge) => {
      calls.push(`deleteMany:${ids.join(',')}`);
      expect(judge).toBe(stillDeletable);
      return { deleted: ids.length, failed: 0, skipped: [], deletedIds: ids };
    });
    const result = await deleteSessionsWithCleanup('p', ['x', 'y'], stillDeletable);
    expect(result).toEqual({ deleted: 1, failed: 0, skipped: ['y'] });
    expect(calls).toEqual(['evict:x', 'deleteMany:x', 'unread:x', 'closeViews:x', 'cards:x', 'chainFailures:x', 'lastError:x', 'handoffs:x', 'records:x', 'emit:project:p:session:list-change:{"projectSlug":"p"}', 'dashboard:p']);
  });

  it('deleteSessionWithCleanup: same order for one session; a delete failure propagates', async () => {
    await deleteSessionWithCleanup('p', 'x');
    expect(calls).toEqual(['evict:x', 'delete:x', 'unread:x', 'closeViews:x', 'cards:x', 'chainFailures:x', 'lastError:x', 'handoffs:x', 'records:x', 'emit:project:p:session:list-change:{"projectSlug":"p"}', 'dashboard:p']);
    vi.mocked(sessionService.deleteSession).mockRejectedValueOnce(new Error('ENOENT'));
    await expect(deleteSessionWithCleanup('p', 'y')).rejects.toThrow('ENOENT');
  });

  it('deleteSessionWithCleanup: a turn that started during the engine release keeps its session (RU-09.1.2 v2 #12)', async () => {
    const stillDeletable = vi.fn(() => !calls.includes('evict:x'));
    await expect(deleteSessionWithCleanup('p', 'x', stillDeletable)).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    expect(calls).toEqual(['evict:x']);
  });

  // SR-D v2 #14: the other screens of the project hear about a pin, a rename and a delete —
  // the list re-reads, and a delete also refreshes the project card's unread count (after
  // the deleted sessions' unread marks are gone).
  it('SR-D v2 #14: rename and pin tell the project room the list changed', async () => {
    expect(await renameSession('p', 's1', 'New name')).toBe('New name');
    expect(await pinSession('p', 's1', true)).toBe(true);
    expect(calls).toEqual(['name:s1:New name', 'emit:project:p:session:list-change:{"projectSlug":"p"}', 'pin:s1:true', 'emit:project:p:session:list-change:{"projectSlug":"p"}']);
  });

  it('SR-D v2 #14: a batch delete that deleted nothing says nothing', async () => {
    vi.mocked(sessionService.deleteSessions).mockResolvedValueOnce({ deleted: 0, failed: 1, deletedIds: [] });
    await deleteSessionsWithCleanup('p', ['x']);
    expect(calls).toEqual(['evict:x']);
  });

  it('markAllSessionsRead: clears and broadcasts the cleared sessions', async () => {
    expect(await markAllSessionsRead('p')).toEqual(['a', 'b']);
    expect(calls).toEqual(['broadcast:p:a,b']);
  });

  it('exportSessionMarkdown: routes by provider, carries the name, null when not found', async () => {
    expect(await exportSessionMarkdown('p', 's1')).toEqual({ markdown: 'claude:s1', sessionName: 'Login bug', provider: 'claude' });
    expect(exportSessionToMarkdown).toHaveBeenCalledWith('p', 's1', { sessionName: 'Login bug' });
    vi.mocked(sessionService.getSessionProvider).mockResolvedValueOnce('codex');
    expect(await exportSessionMarkdown('p', 's2')).toEqual({ markdown: 'codex:s2', sessionName: null, provider: 'codex' });
    expect(exportCodexSessionToMarkdown).toHaveBeenCalledWith('p', 's2', { sessionName: null });
    expect(await exportSessionMarkdown('p', 'missing')).toBeNull();
  });

  it('normalizeSessionName: trims; empty or non-string = no name', () => {
    expect(normalizeSessionName('  a b  ')).toBe('a b');
    expect(normalizeSessionName('   ')).toBeNull();
    expect(normalizeSessionName(undefined)).toBeNull();
    expect(normalizeSessionName(42)).toBeNull();
  });
});

describe("RU-13.3 v2 #31 — a deleted conversation's reservations end with it", () => {
  beforeEach(() => cancelSchedules.mockClear());

  it('bulk delete: only the conversations actually deleted', async () => {
    await deleteSessionsWithCleanup('p', ['x', 'y']);
    expect(cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'p', sessionIds: ['x'] }]]);
  });

  it('single delete', async () => {
    await deleteSessionWithCleanup('p', 's1');
    expect(cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'p', sessionIds: ['s1'] }]]);
  });

  it('a failed single delete ends nothing', async () => {
    vi.mocked(sessionService.deleteSession).mockRejectedValueOnce(new Error('ENOENT'));
    await expect(deleteSessionWithCleanup('p', 's1')).rejects.toThrow();
    expect(cancelSchedules).not.toHaveBeenCalled();
  });

  it('empty-session cleanup', async () => {
    await cleanupPhantomSessionsWithCleanup('p');
    expect(cancelSchedules.mock.calls).toEqual([[{ projectSlug: 'p', sessionIds: ['ghost'] }]]);
  });
});

describe("RU-05.1 v2 #15 — a deleted conversation's confirmation cards end with it", () => {
  it("empty-session cleanup closes the cleaned-up conversations' cards too", async () => {
    await cleanupPhantomSessionsWithCleanup('p');
    expect(calls).toContain('cards:ghost');
  });
});

// RU-09.1.2 v2 verify21 신규-A (#47): the screens on a deleted conversation leave it before the
// project lists re-read — a socket left in its room would bring it back as a waiting row.
describe("RU-09.1.2 v2 verify21 신규-A — a delete closes the deleted conversations' screens first", () => {
  const closeAt = () => calls.indexOf("closeViews:x");
  const listChangeAt = () => calls.findIndex((c) => c.includes("session:list-change"));

  it("single delete: closes the deleted conversation's screens before the list broadcast", async () => {
    await deleteSessionWithCleanup("p", "x");
    expect(closeAt()).toBeGreaterThan(calls.indexOf("delete:x"));
    expect(closeAt()).toBeLessThan(listChangeAt());
  });

  it("batch delete: only the ids actually deleted — a failed or skipped one keeps its screens", async () => {
    await deleteSessionsWithCleanup("p", ["x", "y"]); // y fails
    expect(calls.filter((c) => c.startsWith("closeViews:"))).toEqual(["closeViews:x"]);
    expect(closeAt()).toBeLessThan(listChangeAt());
    calls.length = 0;
    vi.mocked(sessionService.deleteSessions).mockImplementationOnce(async (_slug, ids) => ({ deleted: ids.length, failed: 0, skipped: [], deletedIds: ids }));
    await deleteSessionsWithCleanup("p", ["x", "z"], (id) => id !== "z"); // z skipped
    expect(calls.filter((c) => c.startsWith("closeViews:"))).toEqual(["closeViews:x"]);
  });

  it("empty-session cleanup closes the cleaned-up conversations' screens", async () => {
    await cleanupPhantomSessionsWithCleanup("p");
    expect(calls).toContain("closeViews:ghost");
    expect(calls.indexOf("closeViews:ghost")).toBeLessThan(calls.findIndex((c) => c.includes("session:list-change")));
  });

  it("a failed single delete closes nothing", async () => {
    vi.mocked(sessionService.deleteSession).mockRejectedValueOnce(new Error("ENOENT"));
    await expect(deleteSessionWithCleanup("p", "x")).rejects.toThrow();
    expect(calls.some((c) => c.startsWith("closeViews:"))).toBe(false);
  });
});
