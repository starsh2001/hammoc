/**
 * RU-01.2.1 v2 #37 — the code rewind's completion toast. The SDK's real rewind answers only
 * `skippedLinks` (tracked files left as they were for link safety); the preview count does not
 * reflect them, so a rewind that skipped some must not report every file restored.
 * RU-03.1 v2 verify9 신규-A — the skip count also counts unchanged linked files; the server's
 * `stillChanged` (paths still differing right after the apply) decides what was left.
 */

// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { toast } from 'sonner';
import { useStreaming } from '../useStreaming';
import { useChatStore } from '../../stores/chatStore';
import { createMockSocket } from '../../test-utils/mockSocket';
import * as socketModule from '../../services/socket';
import i18n from '../../i18n';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock('../../services/socket', () => ({
  getSocket: vi.fn(),
  joinProjectRoom: vi.fn(),
  leaveProjectRoom: vi.fn(),
  rejoinProjectRooms: vi.fn(),
  forceReconnect: vi.fn(),
  disconnectSocket: vi.fn(),
}));

describe('useStreaming — session:rewind-result (RU-01.2.1 v2 #37)', () => {
  let mockSocket: ReturnType<typeof createMockSocket>;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    mockSocket = createMockSocket();
    vi.mocked(socketModule.getSocket).mockReturnValue(mockSocket as unknown as ReturnType<typeof socketModule.getSocket>);
    useChatStore.setState({ isRewinding: true, lastDryRunResult: null });
    renderHook(() => useStreaming());
    // The preview the confirm dialog showed: two files.
    mockSocket.trigger('session:rewind-result', {
      success: true,
      dryRun: true,
      filesChanged: ['a.ts', 'b.ts'],
      insertions: 3,
      deletions: 1,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('warns how many of the previewed files were not put back when the real rewind skipped some', () => {
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false, skippedLinks: 1 });

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(i18n.t('chat:rewind.partialSuccess', { count: 2, skipped: 1 }));
    expect(vi.mocked(toast.warning).mock.calls[0][0]).toContain('2 file(s), but 1 of them were not restored');
    expect(useChatStore.getState().isRewinding).toBe(false);
  });

  // RU-03.1 v2 #23: the SDK answers a rewind that refused every file for link safety as a success.
  it('reports an error, not a partial success, when the real rewind skipped every previewed file', () => {
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false, skippedLinks: 2, stillChanged: ['a.ts', 'b.ts'] });

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(i18n.t('chat:rewind.nothingRestored', { count: 2 }));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain('Nothing was rewound');
    expect(useChatStore.getState().isRewinding).toBe(false);
  });

  // RU-03.1 v2 verify9 신규-A: the skip count also takes in unchanged tracked files with a link at
  // their path — only the paths still differing after the apply say which files were left.
  it('a skip count that covers unchanged linked files is not "nothing rewound": nothing still differs = success', () => {
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false, skippedLinks: 2, stillChanged: [] });

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(i18n.t('chat:rewind.success', { count: 2 }));
  });

  it('counts as left only the previewed files that still differ after the apply', () => {
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false, skippedLinks: 2, stillChanged: ['b.ts', 'unrelated.ts'] });

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(i18n.t('chat:rewind.partialSuccess', { count: 2, skipped: 1 }));
  });

  it('without the still-differing list (an older server) warns with the skip count, never "nothing rewound"', () => {
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false, skippedLinks: 2 });

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(i18n.t('chat:rewind.partialSuccess', { count: 2, skipped: 2 }));
  });

  it('keeps the partial-success warning when the preview count is unknown', () => {
    // A fresh rewind with no preview in this page (the count cache was cleared by the apply above).
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false });
    vi.clearAllMocks();
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false, skippedLinks: 1 });

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledWith(i18n.t('chat:rewind.partialSuccess', { count: 0, skipped: 1 }));
  });

  it('keeps the success toast when the real rewind skipped nothing', () => {
    mockSocket.trigger('session:rewind-result', { success: true, dryRun: false });

    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith(i18n.t('chat:rewind.success', { count: 2 }));
  });
});
