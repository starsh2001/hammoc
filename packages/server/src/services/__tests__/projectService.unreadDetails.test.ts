/**
 * Story 63.2: the unread-details sidecar next to unread-sessions.json, on a
 * real temp project folder (resolveProjectPath spied). The unread file keeps
 * its format; the sidecar is written in the same lock — overwritten on a new
 * turn end even when the mark was already there — pruned of unmarked
 * sessions, and every write to either file is announced to the listener.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { projectService, setUnreadChangeListener, UNREAD_DETAILS_FILE, type UnreadDetail } from '../projectService.js';

let dir: string;
const listener = vi.fn();

const detail = (over: Partial<UnreadDetail> = {}): UnreadDetail => ({ endedAt: 1000, outcome: 'success', source: 'conversation', ...over });
const readJson = async (name: string) => JSON.parse(await fs.readFile(path.join(dir, '.hammoc', name), 'utf-8'));

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'unread-details-'));
  vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue(dir);
  listener.mockClear();
  setUnreadChangeListener(listener);
});

afterEach(async () => {
  setUnreadChangeListener(undefined);
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('Story 63.2 — unread details sidecar', () => {
  it('marking with a detail writes both files; the unread file stays a plain id array', async () => {
    expect(await projectService.setSessionUnread('p', 's1', true, detail())).toBe(true);
    expect(await readJson('unread-sessions.json')).toEqual(['s1']);
    expect(await readJson(UNREAD_DETAILS_FILE)).toEqual({ s1: detail() });
    expect(await projectService.readUnreadSessions(dir)).toEqual(['s1']);
    expect(await projectService.readUnreadDetails(dir)).toEqual({ s1: detail() });
    expect(listener).toHaveBeenCalledWith('p');
  });

  it('already unread: the mark is unchanged (false) but the detail is overwritten and announced', async () => {
    await projectService.setSessionUnread('p', 's1', true, detail());
    listener.mockClear();
    expect(await projectService.setSessionUnread('p', 's1', true, detail({ endedAt: 2000, outcome: 'error', errorSummary: 'boom' }))).toBe(false);
    expect(await readJson('unread-sessions.json')).toEqual(['s1']);
    expect(await readJson(UNREAD_DETAILS_FILE)).toEqual({ s1: detail({ endedAt: 2000, outcome: 'error', errorSummary: 'boom' }) });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a detail write drops the details of sessions no longer marked', async () => {
    await projectService.setSessionUnread('p', 'gone', true, detail());
    await projectService.setSessionUnread('p', 'gone', false);
    await projectService.setSessionUnread('p', 'kept', true, detail({ endedAt: 3000 }));
    expect(await readJson(UNREAD_DETAILS_FILE)).toEqual({ kept: detail({ endedAt: 3000 }) });
  });

  it('a clear, mark-all-read and a no-op are announced only when they write', async () => {
    await projectService.setSessionUnread('p', 's1', true, detail());
    await projectService.setSessionUnread('p', 's2', true, detail());
    listener.mockClear();
    expect(await projectService.setSessionUnread('p', 's1', false)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await projectService.setSessionUnread('p', 's1', false)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(await projectService.clearAllUnreadSessions('p')).toEqual(['s2']);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(await projectService.clearAllUnreadSessions('p')).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('two concurrent turn ends keep both marks and both details (same lock)', async () => {
    await Promise.all([
      projectService.setSessionUnread('p', 'a', true, detail({ endedAt: 1 })),
      projectService.setSessionUnread('p', 'b', true, detail({ endedAt: 2 })),
    ]);
    expect((await readJson('unread-sessions.json')).sort()).toEqual(['a', 'b']);
    expect(await readJson(UNREAD_DETAILS_FILE)).toEqual({ a: detail({ endedAt: 1 }), b: detail({ endedAt: 2 }) });
  });

  it('marking without a detail leaves the sidecar alone; a broken sidecar reads as empty', async () => {
    await projectService.setSessionUnread('p', 's1', true);
    await expect(fs.access(path.join(dir, '.hammoc', UNREAD_DETAILS_FILE))).rejects.toThrow();
    await fs.writeFile(path.join(dir, '.hammoc', UNREAD_DETAILS_FILE), '{"s1": {"endedAt"', 'utf-8');
    expect(await projectService.readUnreadDetails(dir)).toEqual({});
  });

  it('a faulty listener never breaks the write', async () => {
    setUnreadChangeListener(() => { throw new Error('observer down'); });
    expect(await projectService.setSessionUnread('p', 's1', true, detail())).toBe(true);
    expect(await readJson('unread-sessions.json')).toEqual(['s1']);
  });
});

describe('RU-05.2 v2 #3 — a bounded clear keeps a newer turn end', () => {
  it('endedNotAfter older than the recorded turn end leaves the mark (false, no write, no announcement)', async () => {
    await projectService.setSessionUnread('p', 's1', true, detail({ endedAt: 2000 }));
    listener.mockClear();
    expect(await projectService.setSessionUnread('p', 's1', false, undefined, { endedNotAfter: 1000 })).toBe(false);
    expect(await readJson('unread-sessions.json')).toEqual(['s1']);
    expect(listener).not.toHaveBeenCalled();
    expect(await projectService.setSessionUnread('p', 's1', false, undefined, { endedNotAfter: 2000 })).toBe(true);
    expect(await readJson('unread-sessions.json')).toEqual([]);
  });
});
