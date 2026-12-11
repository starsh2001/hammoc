/**
 * The session-origins record (<project>/.hammoc/session-origins.json) on a real
 * temp project folder (resolveProjectPath spied): a record per conversation, the
 * newest SESSION_ORIGINS_MAX kept, and a missing or broken file read as empty.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { projectService, SESSION_ORIGINS_FILE, SESSION_ORIGINS_MAX } from '../projectService.js';

let dir: string;
const file = () => path.join(dir, '.hammoc', SESSION_ORIGINS_FILE);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-origins-'));
  vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue(dir);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('session origins', () => {
  it('records the action per conversation, with its start time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-22T01:00:00.000Z'));
    await projectService.recordSessionOrigin('p', 's1', 'bmad:start-dev:5.8');
    vi.setSystemTime(new Date('2026-10-22T02:00:00.000Z'));
    await projectService.recordSessionOrigin('p', 's2', 'weavedoc-offer:write');

    expect(await projectService.readSessionOriginsBySlug('p')).toEqual({
      s1: { origin: 'bmad:start-dev:5.8', startedAt: '2026-10-22T01:00:00.000Z' },
      s2: { origin: 'weavedoc-offer:write', startedAt: '2026-10-22T02:00:00.000Z' },
    });
  });

  it('keeps only the newest records', async () => {
    const seeded: Record<string, { origin: string; startedAt: string }> = {};
    for (let i = 0; i < SESSION_ORIGINS_MAX; i++) {
      seeded[`old-${i}`] = { origin: 'bmad:x', startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() };
    }
    await fs.mkdir(path.dirname(file()), { recursive: true });
    await fs.writeFile(file(), JSON.stringify(seeded));

    await projectService.recordSessionOrigin('p', 'new', 'bmad:y');

    const kept = await projectService.readSessionOrigins(dir);
    expect(Object.keys(kept)).toHaveLength(SESSION_ORIGINS_MAX);
    expect(kept.new).toBeDefined();
    expect(kept['old-0']).toBeUndefined();
    expect(kept['old-1']).toBeDefined();
  });

  it('reads a missing or broken file as empty, and drops malformed entries', async () => {
    expect(await projectService.readSessionOrigins(dir)).toEqual({});
    await fs.mkdir(path.dirname(file()), { recursive: true });
    await fs.writeFile(file(), '{not json');
    expect(await projectService.readSessionOrigins(dir)).toEqual({});
    await fs.writeFile(file(), JSON.stringify({ ok: { origin: 'a', startedAt: 'b' }, bad: { origin: 1 }, nul: null }));
    expect(await projectService.readSessionOrigins(dir)).toEqual({ ok: { origin: 'a', startedAt: 'b' } });
  });

  it('stop tracking drops only that conversation; an unknown id changes nothing', async () => {
    await projectService.recordSessionOrigin('p', 's1', 'bmad:a');
    await projectService.recordSessionOrigin('p', 's2', 'bmad:b');
    await projectService.forgetSessionOrigin('p', 's1');
    expect(Object.keys(await projectService.readSessionOrigins(dir))).toEqual(['s2']);
    await projectService.forgetSessionOrigin('p', 'nope');
    expect(Object.keys(await projectService.readSessionOrigins(dir))).toEqual(['s2']);
  });

  it('refuses an unknown project', async () => {
    vi.spyOn(projectService, 'resolveProjectPath').mockResolvedValue(null);
    await expect(projectService.recordSessionOrigin('p', 's1', 'a')).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });
  });
});

describe('RU-04.2.1 v2 #10 — the round of a repeating step', () => {
  it('keeps the round with the record; an older record without one still reads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-27T01:00:00.000Z'));
    await fs.mkdir(path.dirname(file()), { recursive: true });
    await fs.writeFile(file(), JSON.stringify({ old: { origin: 'bmad:review-fixed:5.8', startedAt: '2026-10-01T00:00:00.000Z' } }));

    await projectService.recordSessionOrigin('p', 'new', 'bmad:review-fixed:5.8', 'rev:abc');

    expect(await projectService.readSessionOriginsBySlug('p')).toEqual({
      old: { origin: 'bmad:review-fixed:5.8', startedAt: '2026-10-01T00:00:00.000Z' },
      new: { origin: 'bmad:review-fixed:5.8', round: 'rev:abc', startedAt: '2026-10-27T01:00:00.000Z' },
    });
  });

  describe('SR-B v2 #10 — a conversation the engine re-keyed keeps its record', () => {
    it('the record written under the provisional id moves to the confirmed id', async () => {
      await projectService.recordSessionOrigin('p', 'provisional-1', 'bmad:start-dev:5.8');
      await projectService.moveSessionOrigin('p', 'provisional-1', 'thread-1');
      const records = await projectService.readSessionOriginsBySlug('p');
      expect(records['provisional-1']).toBeUndefined();
      expect(records['thread-1']).toMatchObject({ origin: 'bmad:start-dev:5.8' });
    });

    it('a record request that arrives after the re-key lands on the confirmed id', async () => {
      await projectService.moveSessionOrigin('p', 'provisional-2', 'thread-2');
      await projectService.recordSessionOrigin('p', 'provisional-2', 'grovespec:next');
      const records = await projectService.readSessionOriginsBySlug('p');
      expect(records['provisional-2']).toBeUndefined();
      expect(records['thread-2']).toMatchObject({ origin: 'grovespec:next' });
    });
  });
});
