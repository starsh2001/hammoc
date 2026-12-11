/**
 * PreferencesService Telegram Tests
 * Story 10.4: Telegram settings read/write with env var fallback
 *
 * Same isolation as preferencesService.test.ts: a per-test temp home via
 * HAMMOC_HOME_OVERRIDE, real file round-trips, no fs spies to fall through.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { preferencesService } from '../preferencesService.js';

// Mock config
vi.mock('../../config/index.js', () => ({
  config: {
    telegram: {
      botToken: '',
      chatId: '',
      enabled: false,
    },
  },
}));

describe('PreferencesService - Telegram', () => {
  let tmpHome: string;
  const prefsPath = () => path.join(tmpHome, '.hammoc', 'preferences.json');

  const seedFile = async (body: unknown) => {
    await fs.mkdir(path.dirname(prefsPath()), { recursive: true });
    await fs.writeFile(prefsPath(), JSON.stringify(body, null, 2), 'utf-8');
  };
  const readFileJson = async () =>
    JSON.parse(await fs.readFile(prefsPath(), 'utf-8')) as Record<string, unknown>;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'prefs-tg-home-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  describe('getTelegramSettings', () => {
    it('TC-S1: returns defaults when not configured', async () => {
      await seedFile({});

      const result = await preferencesService.getTelegramSettings();

      expect(result.maskedBotToken).toBe('');
      expect(result.chatId).toBe('');
      expect(result.enabled).toBe(false);
      expect(result.notifyPermission).toBe(true);
      expect(result.notifyComplete).toBe(true);
      expect(result.notifyError).toBe(true);
      expect(result.hasBotToken).toBe(false);
      expect(result.hasChatId).toBe(false);
    });

    it('TC-S2: masks bot token correctly (last 4 chars)', async () => {
      await seedFile({ telegram: { botToken: '1234567890:ABCdefGhIjKlmnop1234', chatId: '999' } });

      const result = await preferencesService.getTelegramSettings();

      expect(result.maskedBotToken).toBe('••••••••1234');
      expect(result.hasBotToken).toBe(true);
    });

    it('TC-S3: falls back to env vars when preferences not set', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'env-token-ABCD';
      process.env.TELEGRAM_CHAT_ID = 'env-chat-id';

      // Re-import to get updated config mock
      const { config } = await import('../../config/index.js');
      (config as { telegram: { botToken: string; chatId: string; enabled: boolean } }).telegram.botToken = 'env-token-ABCD';
      (config as { telegram: { botToken: string; chatId: string; enabled: boolean } }).telegram.chatId = 'env-chat-id';

      await seedFile({});

      const result = await preferencesService.getTelegramSettings();

      expect(result.maskedBotToken).toBe('••••••••ABCD');
      expect(result.chatId).toBe('env-chat-id');
      expect(result.envOverrides).toContain('botToken');
      expect(result.envOverrides).toContain('chatId');
      expect(result.hasBotToken).toBe(true);
      expect(result.hasChatId).toBe(true);

      // Cleanup
      (config as { telegram: { botToken: string; chatId: string; enabled: boolean } }).telegram.botToken = '';
      (config as { telegram: { botToken: string; chatId: string; enabled: boolean } }).telegram.chatId = '';
    });

    it('TC-S5: enabled requires botToken + chatId + enabled=true', async () => {
      await seedFile({ telegram: { botToken: 'tok1234', chatId: '999', enabled: true } });
      const result = await preferencesService.getTelegramSettings();
      expect(result.enabled).toBe(true);

      // Without enabled flag
      await seedFile({ telegram: { botToken: 'tok1234', chatId: '999' } });
      const result2 = await preferencesService.getTelegramSettings();
      expect(result2.enabled).toBe(false);
    });

    it('TC-S6: envOverrides only includes env var fields', async () => {
      process.env.TELEGRAM_BOT_TOKEN = 'some-token';
      delete process.env.TELEGRAM_CHAT_ID;

      await seedFile({});

      const result = await preferencesService.getTelegramSettings();

      expect(result.envOverrides).toEqual(['botToken']);
    });
  });

  describe('updateTelegramSettings', () => {
    it('TC-S4: null value removes field from preferences', async () => {
      await seedFile({ telegram: { botToken: 'tok1234', chatId: '999', enabled: true } });

      await preferencesService.updateTelegramSettings({ botToken: null });

      const written = await readFileJson();
      const telegram = written.telegram as Record<string, unknown>;
      expect(telegram.botToken).toBeUndefined();
      expect(telegram.chatId).toBe('999');
    });
  });
});
