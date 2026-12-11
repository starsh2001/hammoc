/**
 * lastTurnErrorStore — the per-session file behind "this conversation ended on
 * an error" surviving a leave, a re-entry and a server restart (the prompt
 * draft's persistence), cleared when the next turn starts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ResultErrorCard } from '@hammoc/shared';

const card: ResultErrorCard = {
  subtype: 'error_api_rate_limit',
  result: "You've hit your session limit · resets 12am (Asia/Seoul)",
};

let home: string;
const fileOf = (sessionId: string) => path.join(home, '.hammoc', 'last-turn-errors', `${sessionId}.json`);

async function loadStore() {
  return (await import('../lastTurnErrorStore.js')).lastTurnErrorStore;
}

describe('lastTurnErrorStore', () => {
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'hammoc-last-turn-error-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    vi.resetModules();
  });

  afterEach(() => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('keeps the card in a file per session and reads it back', async () => {
    const store = await loadStore();
    store.remember('s-1', card);
    expect(await store.read('s-1')).toEqual(card);
    expect(JSON.parse(fs.readFileSync(fileOf('s-1'), 'utf-8'))).toEqual(card);
    expect(await store.read('s-2')).toBeNull();
  });

  it('survives a server restart (a fresh module reads the file)', async () => {
    (await loadStore()).remember('s-1', card);
    expect(await (await loadStore()).read('s-1')).toEqual(card); // settles the write
    vi.resetModules();
    expect(await (await loadStore()).read('s-1')).toEqual(card);
  });

  it('forgets it when the next turn starts — even when the clear is issued right behind the write', async () => {
    const store = await loadStore();
    store.remember('s-1', card);
    store.forget('s-1');
    expect(await store.read('s-1')).toBeNull();
    expect(fs.existsSync(fileOf('s-1'))).toBe(false);
  });

  it('a later card replaces an earlier one; forgetting a session without a card is quiet', async () => {
    const store = await loadStore();
    store.forget('s-1');
    store.remember('s-1', { subtype: 'error', result: 'first' });
    store.remember('s-1', { subtype: 'error', result: 'second' });
    expect(await store.read('s-1')).toEqual({ subtype: 'error', result: 'second' });
  });

  it('never writes outside its folder for an id that names a path', async () => {
    const store = await loadStore();
    for (const id of ['../escape', 'a/b', '.hidden', '..']) {
      store.remember(id, card);
      expect(await store.read(id)).toBeNull();
    }
    expect(fs.existsSync(path.join(home, '.hammoc', 'escape.json'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.hammoc', 'last-turn-errors'))).toBe(false);
  });

  it('reads an unreadable record as no card', async () => {
    fs.mkdirSync(path.dirname(fileOf('s-1')), { recursive: true });
    fs.writeFileSync(fileOf('s-1'), '{not json');
    const store = await loadStore();
    expect(await store.read('s-1')).toBeNull();
    fs.writeFileSync(fileOf('s-1'), JSON.stringify({ subtype: 1 }));
    expect(await store.read('s-1')).toBeNull();
  });
});
