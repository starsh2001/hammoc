/**
 * RU-13.3 v2 #13·#14: the VAPID key cache and the secret files' creation mode.
 * Runs against a real temp `~/.hammoc` (os.homedir spied to a temp dir).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';

vi.mock('../preferencesService.js', () => ({ preferencesService: {} }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'webpush-ru133-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

async function freshService() {
  return (await import('../webPushService.js')).webPushService;
}

describe('webPushService — RU-13.3 v2', () => {
  it('#13: a generated key whose save failed is not handed out — the next read generates and SAVES the one it returns', async () => {
    const service = await freshService();
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('no space'), { code: 'ENOSPC' }));
    await expect(service.getVapidPublicKey()).rejects.toThrow('no space');

    const key = await service.getVapidPublicKey();
    const saved = JSON.parse(readFileSync(path.join(home, '.hammoc', 'vapid-keys.json'), 'utf-8'));
    expect(saved.publicKey).toBe(key);
  });

  it('#14: the VAPID key and subscription files are written owner-only from creation', async () => {
    const service = await freshService();
    const writeFile = vi.spyOn(fs, 'writeFile');
    await service.getVapidPublicKey();
    await service.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: { p256dh: 'p', auth: 'a' } });

    const secretWrites = writeFile.mock.calls.filter(([file]) => String(file).includes('.tmp-'));
    expect(secretWrites).toHaveLength(2);
    for (const [, , options] of secretWrites) {
      expect(options).toMatchObject({ mode: 0o600 });
    }
    if (process.platform !== 'win32') {
      for (const name of ['vapid-keys.json', 'push-subscriptions.json']) {
        expect((await fs.stat(path.join(home, '.hammoc', name))).mode & 0o777).toBe(0o600);
      }
    }
  });
});
