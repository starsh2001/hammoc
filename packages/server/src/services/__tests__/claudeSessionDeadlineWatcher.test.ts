/**
 * RU-13.3 v2 #8 (notification matrix N-27): the Claude login's absolute deadline is told
 * once, a day ahead (or at once when already past), per deadline value.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../cliService.js', () => ({ cliService: {} }));
vi.mock('../notificationService.js', () => ({ notificationService: {} }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));

import { ClaudeSessionDeadlineWatcher, DEADLINE_NOTICE_LEAD_MS } from '../claudeSessionDeadlineWatcher.js';

const NOW = Date.UTC(2026, 9, 27, 3);
const HOUR = 3_600_000;

function watcher(deadline: () => number | null) {
  const notices: Array<{ expiresAt: number; expired: boolean }> = [];
  let now = NOW;
  const w = new ClaudeSessionDeadlineWatcher({
    readDeadline: async () => deadline(),
    notify: async (input) => { notices.push(input); },
    now: () => now,
  });
  return { w, notices, setNow: (t: number) => { now = t; } };
}

describe('ClaudeSessionDeadlineWatcher (RU-13.3 v2 #8)', () => {
  it('stays quiet more than a day ahead, tells once inside the last day', async () => {
    const deadline = NOW + DEADLINE_NOTICE_LEAD_MS + HOUR;
    const { w, notices, setNow } = watcher(() => deadline);
    await w.checkOnce();
    expect(notices).toEqual([]);
    setNow(NOW + 2 * HOUR);
    await w.checkOnce();
    await w.checkOnce();
    expect(notices).toEqual([{ expiresAt: deadline, expired: false }]);
  });

  it('a deadline already past is told as ended', async () => {
    const { w, notices } = watcher(() => NOW - HOUR);
    await w.checkOnce();
    expect(notices).toEqual([{ expiresAt: NOW - HOUR, expired: true }]);
  });

  it('a re-login\'s new deadline is told again in its own last day; no credential, nothing', async () => {
    let deadline: number | null = NOW + HOUR;
    const { w, notices } = watcher(() => deadline);
    await w.checkOnce();
    deadline = NOW + 2 * HOUR;
    await w.checkOnce();
    deadline = null;
    await w.checkOnce();
    expect(notices.map((n) => n.expiresAt)).toEqual([NOW + HOUR, NOW + 2 * HOUR]);
  });
});
