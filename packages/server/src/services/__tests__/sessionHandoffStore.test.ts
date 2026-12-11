/**
 * sessionHandoffStore (SR-D v2 #5) — the per-session file behind the "moved to" notice
 * in a failed conversation: where the engine fallback sent its messages, surviving a
 * leave, another device and a server restart, and never cleared by a later turn.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionHandoffRecord } from '../sessionHandoffStore.js';

let home: string;
const fileOf = (sessionId: string) => path.join(home, '.hammoc', 'session-handoffs', `${sessionId}.json`);

const record = (n: number, overrides: Partial<SessionHandoffRecord> = {}): SessionHandoffRecord => ({
  at: new Date(Date.UTC(2026, 10, 2, 3, 0, n)).toISOString(),
  fromProvider: 'claude',
  toProvider: 'codex',
  toSessionId: `codex-${n}`,
  reason: 'limit',
  ...overrides,
});

async function loadStore() {
  return await import('../sessionHandoffStore.js');
}

describe('sessionHandoffStore', () => {
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hammoc-session-handoffs-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps every moved message of a session, oldest first, in a file of its own', async () => {
    const { sessionHandoffStore } = await loadStore();
    await sessionHandoffStore.remember('s-1', record(1));
    await sessionHandoffStore.remember('s-1', record(2, { fromProvider: 'codex', toProvider: 'claude', reason: 'error' }));
    expect(await sessionHandoffStore.read('s-1')).toEqual([
      record(1),
      record(2, { fromProvider: 'codex', toProvider: 'claude', reason: 'error' }),
    ]);
    expect(await sessionHandoffStore.read('s-2')).toEqual([]);
    expect(fs.existsSync(fileOf('s-1'))).toBe(true);
  });

  it('survives a server restart (a fresh module reads the file)', async () => {
    await (await loadStore()).sessionHandoffStore.remember('s-1', record(1));
    vi.resetModules();
    expect(await (await loadStore()).sessionHandoffStore.read('s-1')).toEqual([record(1)]);
  });

  it('a read issued right after a remember waits for it', async () => {
    const { sessionHandoffStore } = await loadStore();
    const written = sessionHandoffStore.remember('s-1', record(1));
    expect(await sessionHandoffStore.read('s-1')).toEqual([record(1)]);
    await written;
  });

  it('keeps only the newest SESSION_HANDOFFS_MAX moves of one session', async () => {
    const { sessionHandoffStore, SESSION_HANDOFFS_MAX } = await loadStore();
    for (let n = 0; n < SESSION_HANDOFFS_MAX + 2; n++) await sessionHandoffStore.remember('s-1', record(n));
    const kept = await sessionHandoffStore.read('s-1');
    expect(kept).toHaveLength(SESSION_HANDOFFS_MAX);
    expect(kept[0]).toEqual(record(2));
  });

  it('drops malformed entries and never names a file outside its folder', async () => {
    const { sessionHandoffStore } = await loadStore();
    fs.mkdirSync(path.dirname(fileOf('s-1')), { recursive: true });
    fs.writeFileSync(fileOf('s-1'), JSON.stringify([record(1), { at: 1 }, null, { ...record(2), reason: 'other' }]));
    expect(await sessionHandoffStore.read('s-1')).toEqual([record(1)]);

    await sessionHandoffStore.remember('../escape', record(3));
    expect(await sessionHandoffStore.read('../escape')).toEqual([]);
    expect(fs.existsSync(path.join(home, '.hammoc', 'escape.json'))).toBe(false);
  });

  describe('RU-01.2.1 v2 #38 a rekey moves the records to the confirmed id', () => {
    it('the confirmed id reads them, the provisional file is gone', async () => {
      const { sessionHandoffStore } = await loadStore();
      await sessionHandoffStore.remember('provisional-1', record(1));
      await sessionHandoffStore.move('provisional-1', 'thread-1');
      expect(await sessionHandoffStore.read('thread-1')).toEqual([record(1)]);
      expect(await sessionHandoffStore.read('provisional-1')).toEqual([]);
      expect(fs.existsSync(fileOf('provisional-1'))).toBe(false);
    });

    it('joins records already under the confirmed id, oldest first', async () => {
      const { sessionHandoffStore } = await loadStore();
      await sessionHandoffStore.remember('provisional-1', record(2));
      await sessionHandoffStore.remember('thread-1', record(1));
      await sessionHandoffStore.remember('thread-1', record(3));
      await sessionHandoffStore.move('provisional-1', 'thread-1');
      expect(await sessionHandoffStore.read('thread-1')).toEqual([record(1), record(2), record(3)]);
    });

    it('nothing to move writes nothing', async () => {
      const { sessionHandoffStore } = await loadStore();
      await sessionHandoffStore.move('provisional-1', 'thread-1');
      expect(fs.existsSync(fileOf('thread-1'))).toBe(false);
    });

    it('a failed write keeps the records under the provisional id', async () => {
      const { sessionHandoffStore } = await loadStore();
      await sessionHandoffStore.remember('provisional-1', record(1));
      // The confirmed id's path is taken by a directory: its write fails.
      fs.mkdirSync(fileOf('thread-1'), { recursive: true });
      await sessionHandoffStore.move('provisional-1', 'thread-1');
      expect(await sessionHandoffStore.read('provisional-1')).toEqual([record(1)]);
    });
  });
});
