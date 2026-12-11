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

const { mockNotify } = vi.hoisted(() => ({ mockNotify: vi.fn() }));
vi.mock('../../handlers/websocket.js', () => ({
  notifyRepresentativeSummaryChanged: mockNotify,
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
  });
});
