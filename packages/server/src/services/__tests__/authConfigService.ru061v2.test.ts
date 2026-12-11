/**
 * RU-06.1 v2 regression tests for authConfigService — against a real temp home and real bcrypt,
 * because every finding here lives in the interleaving of a real file and a real async hash.
 *
 *   #9  — the config read-modify-write straddled the bcrypt await
 *   #10 — config.json was rewritten in place
 *   #11 — the session version fell back to 1 when the config vanished
 *   #22 — bcrypt silently ignored everything past byte 72
 *   #24 — a version written by another process reached open sockets only on the next request
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs';
import bcrypt from 'bcrypt';

const { tmpHome } = vi.hoisted(() => ({
  tmpHome: `${process.env.TEMP || process.env.TMPDIR || '/tmp'}/hammoc-authcfg-ru061-${process.pid}`,
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => tmpHome };
});

// Wrap writeFileSync so a case can make ONE write die halfway (ENOSPC / killed process).
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, writeFileSync: vi.fn(actual.writeFileSync) };
});

import {
  AuthConfigService,
  writeAuthConfigFile,
  getCurrentSecretVersion,
  onSecretVersionChange,
  resetSecretVersionCacheForTests,
} from '../authConfigService.js';

const configPath = () => path.join(tmpHome, '.hammoc', 'config.json');
const readConfigFile = () => JSON.parse(fs.readFileSync(configPath(), 'utf-8'));
const PASSWORD = 'correct-horse-battery-staple';

describe('authConfigService — RU-06.1 v2', () => {
  let service: AuthConfigService;

  beforeEach(async () => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.mkdirSync(tmpHome, { recursive: true });
    resetSecretVersionCacheForTests();
    service = new AuthConfigService();
    await service.setPassword(PASSWORD);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(fs.writeFileSync).mockClear();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  describe('#9 — read-modify-write across the hash', () => {
    it('gives two overlapping password changes two different versions', async () => {
      expect(readConfigFile().secretVersion).toBe(1);

      await Promise.all([service.resetPassword('second-password-123'), service.resetPassword('third-password-456')]);

      // Both used to read version 1 before hashing and both wrote 2: the later password then
      // left the earlier one's sessions valid, and no socket revocation fired for it.
      expect(readConfigFile().secretVersion).toBe(3);
      expect(getCurrentSecretVersion()).toBe(3);
    });

    it('keeps an API key saved while the new password was being hashed', async () => {
      const change = service.resetPassword('second-password-123');
      // What POST /api/config/api-key does, landing while bcrypt runs.
      writeAuthConfigFile({ ...readConfigFile(), anthropicApiKey: 'sk-ant-saved-mid-hash' });
      await change;

      expect(readConfigFile().anthropicApiKey).toBe('sk-ant-saved-mid-hash');
      expect(await service.verifyPassword('second-password-123')).toBe(true);
    });
  });

  describe('#10 — atomic config write', () => {
    it('leaves the previous config intact when a write dies halfway', async () => {
      const before = fs.readFileSync(configPath(), 'utf-8');
      vi.mocked(fs.writeFileSync).mockImplementationOnce((file, data) => {
        // Half the bytes reach the disk, then the volume is full.
        const text = String(data);
        fs.appendFileSync(String(file), text.slice(0, text.length / 2));
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      });

      expect(() => writeAuthConfigFile({ ...readConfigFile(), anthropicApiKey: 'sk-ant-x' })).toThrow(/ENOSPC/);

      expect(fs.readFileSync(configPath(), 'utf-8')).toBe(before);
      expect(service.isPasswordConfigured()).toBe(true);
      // No temp file is left behind next to it.
      expect(fs.readdirSync(path.dirname(configPath()))).toEqual(['config.json']);
    });
  });

  describe('#11 — the session version never moves backwards', () => {
    it('does not accept a revoked version again after config.json disappears', async () => {
      await service.resetPassword('second-password-123'); // v1 cookies revoked
      expect(getCurrentSecretVersion()).toBe(2);

      fs.rmSync(configPath());

      const version = getCurrentSecretVersion();
      expect(version).not.toBe(1);
      // Losing the config also ends the sessions issued under it.
      expect(version).toBeGreaterThan(2);
    });

    it('starts a fresh setup above every version issued before', async () => {
      await service.resetPassword('second-password-123');
      fs.rmSync(configPath());
      const afterLoss = getCurrentSecretVersion();

      await service.setPassword('fresh-setup-password');

      expect(readConfigFile().secretVersion).toBeGreaterThanOrEqual(afterLoss);
      expect(getCurrentSecretVersion()).toBe(afterLoss);
    });
  });

  describe('#22 — bcrypt 72-byte input limit', () => {
    const head = 'A'.repeat(72);

    it('rejects the old password after a change that only edits bytes past 72', async () => {
      await service.resetPassword(`${head}old`);
      await service.resetPassword(`${head}new`);

      expect(await service.verifyPassword(`${head}new`)).toBe(true);
      expect(await service.verifyPassword(`${head}old`)).toBe(false);
    });

    it('counts every byte of a long multi-byte passphrase', async () => {
      const longKorean = '가나다라마바사아자차카타'.repeat(3); // 36 chars, 108 bytes
      await service.resetPassword(`${longKorean}하`);

      expect(await service.verifyPassword(`${longKorean}하`)).toBe(true);
      expect(await service.verifyPassword(`${longKorean}허`)).toBe(false);
    });

    it('still verifies a long password hashed before the change (raw-input hash)', async () => {
      const legacy = `${head}legacy`;
      writeAuthConfigFile({ ...readConfigFile(), passwordHash: await bcrypt.hash(legacy, 4) });

      expect(await service.verifyPassword(legacy)).toBe(true);
    });
  });

  describe('#24 — another process\'s version change reaches open sockets', () => {
    it('notifies subscribers without waiting for an HTTP request', () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      expect(getCurrentSecretVersion()).toBe(1);
      const listener = vi.fn();
      const unsubscribe = onSecretVersionChange(listener);
      try {
        // `hammoc --reset-password` run from another process: only the file changes.
        fs.writeFileSync(configPath(), JSON.stringify({ ...readConfigFile(), secretVersion: 2, note: 'reset' }));

        vi.advanceTimersByTime(2_000);

        expect(listener).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribe();
      }
    });
  });
});
