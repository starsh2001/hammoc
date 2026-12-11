/**
 * Story 53.2, Task 2.3 — runnerOwner snapshot decoration on the session-list
 * response (the reconnect recovery path: list refetch = snapshot).
 *
 * Sibling of sessionController.test.ts (same mock shape). The decoration is
 * driven by the REAL shared ownership ledger + the REAL resolution ladder —
 * owners registered here are released in afterEach so nothing leaks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Request, Response } from 'express';

const {
  mockListSessionsBySlug,
  mockIsValidPathParam,
  mockSessionFileExists,
  mockListFilelessSessionIds,
  mockTruncateFirstPrompt,
  mockReadSessionNamesBySlug,
  mockReadPinnedSessionsBySlug,
  mockReadUnreadSessionsBySlug,
  mockGetActiveStreamStartTimes,
  mockGetJoinedSessionIdsByProject,
  mockGetActiveStreamMetaByProject,
} = vi.hoisted(() => ({
  mockListSessionsBySlug: vi.fn(),
  mockIsValidPathParam: vi.fn(() => true),
  mockSessionFileExists: vi.fn(() => false),
  mockListFilelessSessionIds: vi.fn(),
  mockTruncateFirstPrompt: vi.fn((s: string) => s),
  mockReadSessionNamesBySlug: vi.fn(),
  mockReadPinnedSessionsBySlug: vi.fn(),
  mockReadUnreadSessionsBySlug: vi.fn(),
  mockGetActiveStreamStartTimes: vi.fn(),
  mockGetJoinedSessionIdsByProject: vi.fn(),
  mockGetActiveStreamMetaByProject: vi.fn(),
}));

vi.mock('../../services/sessionService', () => ({
  sessionService: {
    listSessionsBySlug: mockListSessionsBySlug,
    isValidPathParam: mockIsValidPathParam,
    sessionFileExists: mockSessionFileExists,
    listFilelessSessionIds: mockListFilelessSessionIds,
    truncateFirstPrompt: mockTruncateFirstPrompt,
  },
}));

vi.mock('../../services/projectService', () => ({
  projectService: {
    readSessionNamesBySlug: mockReadSessionNamesBySlug,
    readPinnedSessionsBySlug: mockReadPinnedSessionsBySlug,
    readUnreadSessionsBySlug: mockReadUnreadSessionsBySlug,
    setSessionUnread: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock('../../handlers/websocket', () => ({
  getActiveStreamStartTimes: mockGetActiveStreamStartTimes,
  getJoinedSessionIdsByProject: mockGetJoinedSessionIdsByProject,
  getActiveStreamMetaByProject: mockGetActiveStreamMetaByProject,
  sessionHasPendingQuestion: vi.fn(() => false),
  // RU-09.1.2 v2 #46: the awaiting-answer row mark (and the delete judgment).
  isSessionAwaitingAnswer: vi.fn(() => false),
  broadcastSessionsRead: vi.fn(),
  kickSessionViewers: vi.fn(),
  kickAllSessionViewers: vi.fn(),
}));

import { sessionController } from '../sessionController';
import { sharedSessionOwnershipLedger } from '../../services/scriptRunner/sessionOwnership';

const OWNER_INSTANCE_ID = 'inst-53-2-snapshot';
const HOOKS = { pendingRequestId: () => undefined };

function makeRow(sessionId: string) {
  return {
    sessionId,
    firstPrompt: `prompt ${sessionId}`,
    messageCount: 1,
    created: '2026-09-25T00:00:00Z',
    modified: '2026-09-25T00:00:00Z',
  };
}

describe('sessionController.list — runnerOwner decoration (Story 53.2)', () => {
  let mockReq: Partial<Request>;
  let mockRes: Partial<Response>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockReq = {
      params: { projectSlug: 'test-project' },
      query: {},
      t: vi.fn((key: string) => key),
      language: 'en',
    };
    mockRes = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };

    mockIsValidPathParam.mockReturnValue(true);
    mockSessionFileExists.mockReturnValue(false);
    mockListFilelessSessionIds.mockResolvedValue(new Set<string>());
    mockGetActiveStreamStartTimes.mockReturnValue(new Map());
    mockGetJoinedSessionIdsByProject.mockReturnValue(new Set<string>());
    mockGetActiveStreamMetaByProject.mockReturnValue([]);
    mockTruncateFirstPrompt.mockImplementation((s: string) => s);
    mockReadSessionNamesBySlug.mockResolvedValue({});
    mockReadPinnedSessionsBySlug.mockResolvedValue([]);
    mockReadUnreadSessionsBySlug.mockResolvedValue([]);
  });

  afterEach(() => {
    // Shared-ledger hygiene (53.1 discipline).
    sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
    vi.resetAllMocks();
  });

  it('decorates ONLY runner-owned rows; unowned rows carry no runnerOwner key', async () => {
    mockListSessionsBySlug.mockResolvedValue({
      sessions: [makeRow('owned-1'), makeRow('free-1')],
      total: 2,
    });
    sharedSessionOwnershipLedger.own('owned-1', {
      instanceId: OWNER_INSTANCE_ID,
      projectSlug: 'test-project',
      displayName: 'snapshot-script #2',
      hooks: HOOKS,
    });

    await sessionController.list(mockReq as Request, mockRes as Response);

    const body = vi.mocked(mockRes.json!).mock.calls[0][0] as {
      sessions: Array<{ sessionId: string; runnerOwner?: { instanceId: string; displayName?: string } }>;
    };
    const owned = body.sessions.find((s) => s.sessionId === 'owned-1')!;
    const free = body.sessions.find((s) => s.sessionId === 'free-1')!;
    expect(owned.runnerOwner).toEqual({
      instanceId: OWNER_INSTANCE_ID,
      displayName: 'snapshot-script #2',
    });
    expect('runnerOwner' in free).toBe(false);
  });

  it('omits displayName when unresolvable (no ledger name, no registry entry) — client falls back to instanceId', async () => {
    mockListSessionsBySlug.mockResolvedValue({ sessions: [makeRow('owned-2')], total: 1 });
    sharedSessionOwnershipLedger.own('owned-2', {
      instanceId: OWNER_INSTANCE_ID,
      projectSlug: 'test-project',
      hooks: HOOKS, // no displayName — the child-acquired shape
    });

    await sessionController.list(mockReq as Request, mockRes as Response);

    const body = vi.mocked(mockRes.json!).mock.calls[0][0] as {
      sessions: Array<{ runnerOwner?: { instanceId: string; displayName?: string } }>;
    };
    expect(body.sessions[0].runnerOwner).toEqual({ instanceId: OWNER_INSTANCE_ID });
  });

  it('decorates file-less waiting rows through the same ladder', async () => {
    mockListSessionsBySlug.mockResolvedValue({ sessions: [], total: 0 });
    mockGetActiveStreamMetaByProject.mockReturnValue([
      { sessionId: 'waiting-owned', firstPrompt: 'runner turn' },
    ]);
    sharedSessionOwnershipLedger.own('waiting-owned', {
      instanceId: OWNER_INSTANCE_ID,
      projectSlug: 'test-project',
      displayName: 'snapshot-script #3',
      hooks: HOOKS,
    });

    await sessionController.list(mockReq as Request, mockRes as Response);

    const body = vi.mocked(mockRes.json!).mock.calls[0][0] as {
      sessions: Array<{ sessionId: string; isWaiting?: boolean; runnerOwner?: unknown }>;
    };
    const waiting = body.sessions.find((s) => s.sessionId === 'waiting-owned')!;
    expect(waiting.isWaiting).toBe(true);
    expect(waiting.runnerOwner).toEqual({
      instanceId: OWNER_INSTANCE_ID,
      displayName: 'snapshot-script #3',
    });
  });

  it('BS-34: carries the runner group on owned rows and pages by it', async () => {
    mockListSessionsBySlug.mockResolvedValue({
      sessions: [makeRow('owned-3'), makeRow('free-3')],
      total: 2,
    });
    sharedSessionOwnershipLedger.own('owned-3', {
      instanceId: OWNER_INSTANCE_ID,
      projectSlug: 'test-project',
      displayName: 'snapshot-script #4',
      hooks: HOOKS,
    });

    await sessionController.list(mockReq as Request, mockRes as Response);

    const body = vi.mocked(mockRes.json!).mock.calls[0][0] as {
      sessions: Array<{ sessionId: string; groups?: unknown }>;
    };
    expect(body.sessions.find((s) => s.sessionId === 'owned-3')!.groups).toEqual([
      { kind: 'runner', id: OWNER_INSTANCE_ID, label: 'snapshot-script #4' },
    ]);
    expect('groups' in body.sessions.find((s) => s.sessionId === 'free-3')!).toBe(false);
    const { groupOf } = mockListSessionsBySlug.mock.calls[0][1] as { groupOf: (id: string) => string | undefined };
    expect(groupOf('owned-3')).toBe(OWNER_INSTANCE_ID);
    expect(groupOf('free-3')).toBeUndefined();
  });
});
