/**
 * Story 63.2 (AC 8): the news change signal — every unread write re-reads
 * that project's news and fires the `representative:summary` broadcast,
 * whatever path wrote (a turn end, a details-only overwrite, a clear, the
 * delete cleanup's clear, mark-all-read). Real projectService on a temp
 * project folder; the websocket broadcast is a spy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

const { mockNotify, mockCardSignal } = vi.hoisted(() => ({ mockNotify: vi.fn(), mockCardSignal: vi.fn() }));
vi.mock('../../handlers/websocket.js', () => ({
  notifyRepresentativeSummaryChanged: mockNotify,
  // Story 66.6: the project card's refresh (its unread and error counts).
  triggerDashboardStatusChange: mockCardSignal,
  clearSessionUnread: vi.fn(),
  foldConversationLabel: (s: string) => s,
}));

import { projectService, setUnreadChangeListener } from '../projectService.js';
import { wireRepresentativeNewsSignals } from '../representativeNewsService.js';

let dir: string;
const invalidateProject = vi.fn();

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'news-signal-'));
  vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue(dir);
  mockNotify.mockClear();
  mockCardSignal.mockClear();
  invalidateProject.mockClear();
  wireRepresentativeNewsSignals({ invalidateProject });
});

afterEach(async () => {
  setUnreadChangeListener(undefined);
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('Story 63.2 — news change signal wiring', () => {
  it('a turn end, a details-only overwrite, a clear and mark-all-read each invalidate the project and broadcast', async () => {
    const detail = { endedAt: 1, outcome: 'success' as const, source: 'conversation' as const };
    await projectService.setSessionUnread('proj', 's1', true, detail);
    await projectService.setSessionUnread('proj', 's1', true, { ...detail, endedAt: 2 }); // already unread
    await projectService.setSessionUnread('proj', 's1', false); // a screen's clear / the delete cleanup
    await projectService.setSessionUnread('proj', 's2', true, detail);
    await projectService.clearAllUnreadSessions('proj');
    expect(invalidateProject.mock.calls).toEqual([['proj'], ['proj'], ['proj'], ['proj'], ['proj']]);
    expect(mockNotify).toHaveBeenCalledTimes(5);
  });

  it('a write that changes nothing signals nothing', async () => {
    await projectService.setSessionUnread('proj', 'none', false);
    await projectService.clearAllUnreadSessions('proj');
    expect(invalidateProject).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
    expect(mockCardSignal).not.toHaveBeenCalled();
  });

  // Story 66.6 (AC 4): the same single listener re-draws the project card — including the
  // write that changes no mark, only an already-unread conversation's outcome.
  it('each unread write re-draws that project card: a new mark, an outcome-only change (error, then success), a read, mark-all-read', async () => {
    const detail = { endedAt: 1, outcome: 'success' as const, source: 'conversation' as const };
    await projectService.setSessionUnread('proj', 's1', true, detail); // new mark
    expect(mockCardSignal.mock.calls).toEqual([['proj']]);
    await projectService.setSessionUnread('proj', 's1', true, { ...detail, endedAt: 2, outcome: 'error' as const }); // next turn failed, unseen
    await projectService.setSessionUnread('proj', 's1', true, { ...detail, endedAt: 3 }); // and then succeeded
    expect(mockCardSignal).toHaveBeenCalledTimes(3);
    await projectService.setSessionUnread('proj', 's1', false); // read on a screen
    await projectService.setSessionUnread('proj', 's2', true, detail);
    await projectService.clearAllUnreadSessions('proj'); // mark-all-read
    expect(mockCardSignal.mock.calls).toEqual([['proj'], ['proj'], ['proj'], ['proj'], ['proj'], ['proj']]);
    // The news' own signals still go with every write.
    expect(invalidateProject).toHaveBeenCalledTimes(6);
    expect(mockNotify).toHaveBeenCalledTimes(6);
  });

  it('the delete cleanup re-draws the card of the project it cleaned', async () => {
    const detail = { endedAt: 1, outcome: 'error' as const, source: 'conversation' as const };
    await projectService.setSessionUnread('proj', 's1', true, detail);
    mockCardSignal.mockClear();
    await projectService.forgetDeletedSessionsUnread('proj', dir, ['s1']);
    expect(mockCardSignal.mock.calls).toEqual([['proj']]);
  });
});
