/**
 * Preferences Service
 * Manages global user preferences stored at ~/.hammoc/preferences.json
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DEFAULT_PREFERENCES } from '@hammoc/shared';
import type { UserPreferences, TelegramSettings, TelegramSettingsApiResponse, UpdateTelegramSettingsRequest } from '@hammoc/shared';
import { config } from '../config/index.js';
import { migrateSystemPrompt } from './workspaceContext.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('preferencesService');

/**
 * Home override, shared verbatim with `utils/snippetPaths.ts` / `backupSettingsService.ts` —
 * one env var name is the whole point: test isolation has a single source of truth.
 */
const HOME_OVERRIDE_ENV = 'HAMMOC_HOME_OVERRIDE';

class PreferencesService {
  private systemPromptMigrated = false;
  /**
   * Serializes every read-modify-write against preferences.json. Two
   * concurrent PATCHes (two devices, or a toggle racing a debounced save)
   * used to read the same base and each persist its own merge — last write
   * silently dropped the other's keys.
   */
  private writeLock: Promise<unknown> = Promise.resolve();

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeLock.then(fn, fn);
    this.writeLock = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private getDataDir(): string {
    const override = process.env[HOME_OVERRIDE_ENV];
    const home = override && override.length > 0 ? override : os.homedir();
    return path.join(home, '.hammoc');
  }

  private getPreferencesPath(): string {
    return path.join(this.getDataDir(), 'preferences.json');
  }

  /**
   * Read the persisted file. `null` means "no file yet" — the only case where regenerating
   * defaults is correct. A file that exists but does not parse is quarantined to
   * `preferences.json.corrupt-<ts>` (content preserved for manual recovery) and reported as
   * `null`. Every other read error — a transient lock, EBUSY/EPERM — is THROWN: treating it
   * as "no file" and rewriting defaults is exactly what once wiped the real settings.
   */
  private async loadFromDisk(): Promise<UserPreferences | null> {
    const filePath = this.getPreferencesPath();
    let content: string;
    try {
      content = await fs.readFile(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      // A UTF-8 BOM (Windows PowerShell 5.1 `Set-Content -Encoding utf8` writes one) is not
      // JSON — without stripping it a valid file was quarantined and every setting reset.
      return JSON.parse(content.replace(/^\uFEFF/, '')) as UserPreferences;
    } catch (parseErr) {
      const quarantinePath = `${filePath}.corrupt-${Date.now()}`;
      // If even the quarantine move fails, rethrow: never destroy content that could not
      // be preserved first.
      await fs.rename(filePath, quarantinePath);
      log.warn(
        `preferences.json was unparseable — moved to ${quarantinePath} before regenerating defaults ` +
          `(${parseErr instanceof Error ? parseErr.message : String(parseErr)})`,
      );
      return null;
    }
  }

  /**
   * Atomic write: temp file in the same directory, then rename over the target. A concurrent
   * reader can never observe a truncated file mid-write — the interleave that used to
   * parse-fail and cascade into a defaults reset.
   */
  private async persist(prefs: Record<string, unknown>): Promise<void> {
    const target = this.getPreferencesPath();
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmpPath = `${target}.tmp-${process.pid}-${Date.now().toString(36)}`;
    await fs.writeFile(tmpPath, JSON.stringify(prefs, null, 2), 'utf-8');
    try {
      await fs.rename(tmpPath, target);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  private warnReadFailed(err: unknown): void {
    log.warn(
      `preferences read failed, serving defaults without touching the file: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  async readPreferences(): Promise<UserPreferences> {
    let loaded: UserPreferences | null;
    try {
      loaded = await this.loadFromDisk();
    } catch (err) {
      // Serve defaults for THIS call only and leave the file alone — a transient read
      // failure must never become a permanent reset.
      this.warnReadFailed(err);
      return { ...DEFAULT_PREFERENCES };
    }
    if (loaded === null) {
      // Seed defaults under the write lock, re-checking inside it: an unlocked seed could
      // land its rename AFTER a concurrent first save (which also saw "no file") and replace
      // that save with bare defaults.
      const seeded = await this.withWriteLock(async (): Promise<UserPreferences | 'defaults'> => {
        let current: UserPreferences | null;
        try {
          current = await this.loadFromDisk();
        } catch (err) {
          this.warnReadFailed(err);
          return 'defaults';
        }
        if (current !== null) return current;
        await this.persist({ ...DEFAULT_PREFERENCES });
        return 'defaults';
      });
      if (seeded === 'defaults') return { ...DEFAULT_PREFERENCES };
      loaded = seeded;
    }
    const prefs = loaded;

    if (!this.systemPromptMigrated && prefs.customSystemPrompt !== undefined && !prefs._systemPromptMigrationDone) {
      this.systemPromptMigrated = true;
      const result = migrateSystemPrompt(prefs.customSystemPrompt);
      if (result.outcome !== 'none') {
        log.info(`Legacy customSystemPrompt migrated: ${result.outcome}`);
        prefs.customSystemPrompt = result.customSystemPrompt;
        if (result._systemPromptMigrated) prefs._systemPromptMigrated = true;
        prefs._systemPromptMigrationDone = true;
        await this.writePreferences({
          customSystemPrompt: result.customSystemPrompt ?? null as unknown as undefined,
          ...(result._systemPromptMigrated ? { _systemPromptMigrated: true } : {}),
          _systemPromptMigrationDone: true,
        });
      }
    }
    if (!this.systemPromptMigrated) this.systemPromptMigrated = true;

    return prefs;
  }

  /**
   * Returns preferences with environment variable overrides applied.
   * Env vars take precedence over file values.
   */
  async getEffectivePreferences(): Promise<UserPreferences> {
    const prefs = await this.readPreferences();
    if (process.env.CHAT_TIMEOUT_MS) {
      prefs.chatTimeoutMs = parseInt(process.env.CHAT_TIMEOUT_MS, 10);
    }
    return prefs;
  }

  /**
   * Check if terminal feature is enabled.
   * Controlled only by TERMINAL_ENABLED env var / config.terminal.enabled.
   */
  getTerminalEnabled(): boolean {
    return config.terminal.enabled;
  }

  /**
   * Strict variant of readPreferences: a transient read failure (EBUSY/EPERM
   * lock) THROWS instead of answering defaults. For callers that cache the
   * answer (notificationService.reload) — a defaults answer there would
   * silently disable every channel until the next settings save.
   */
  async readPreferencesStrict(): Promise<UserPreferences> {
    const loaded = await this.loadFromDisk();
    return loaded ?? { ...DEFAULT_PREFERENCES };
  }

  /**
   * Run `fn` with the stored preferences while no save can land (under the write lock) — for a
   * caller whose own write elsewhere is judged against these values and must not interleave
   * with a change of them (RU-05.3 v2 #5: a project's permission save bound to the inherited
   * global value). A transient read failure throws.
   */
  withStablePreferences<T>(fn: (prefs: UserPreferences) => Promise<T>): Promise<T> {
    return this.withWriteLock(async () => fn((await this.loadFromDisk()) ?? { ...DEFAULT_PREFERENCES }));
  }

  /**
   * `expect`: runs under the write lock on the values the save is about to merge into — a
   * throw aborts the save (a caller that judged the change against earlier values refuses it
   * when they moved meanwhile — RU-05.3 v2 #5).
   */
  writePreferences(partial: Partial<UserPreferences>, expect?: (existing: UserPreferences) => void): Promise<UserPreferences> {
    return this.withWriteLock(async () => {
      // Strict read on purpose: a transient read failure ABORTS the save (the caller sees the
      // error, the file stays intact) instead of merging the patch into defaults and
      // persisting the wipe.
      const existing = (await this.loadFromDisk()) ?? { ...DEFAULT_PREFERENCES };
      expect?.(existing);
      const merged: Record<string, unknown> = { ...existing };
      for (const [key, value] of Object.entries(partial)) {
        // null signals "clear this field" (JSON.stringify drops undefined, so clients send null)
        if (value === null) delete merged[key];
        else if (value !== undefined) merged[key] = value;
      }
      await this.persist(merged);
      return merged as UserPreferences;
    });
  }

  /**
   * Atomic read-modify-write of ONE top-level object field (telegram/webPush
   * style). The route-level "read prefs, compute object, writePreferences"
   * idiom left a window between its read and the locked write — this folds
   * the whole merge under the lock.
   */
  updateObjectField<K extends keyof UserPreferences>(
    key: K,
    merge: (current: UserPreferences[K] | undefined) => UserPreferences[K] | undefined,
  ): Promise<UserPreferences> {
    return this.withWriteLock(async () => {
      const existing = (await this.loadFromDisk()) ?? { ...DEFAULT_PREFERENCES };
      const merged: Record<string, unknown> = { ...existing };
      const next = merge((existing as UserPreferences)[key]);
      if (next === undefined) delete merged[key as string];
      else merged[key as string] = next;
      await this.persist(merged);
      return merged as UserPreferences;
    });
  }

  /**
   * Returns Telegram settings with env var fallback and masking.
   * Priority: preferences.json > environment variables
   */
  async getTelegramSettings(): Promise<TelegramSettingsApiResponse> {
    const prefs = await this.readPreferences();
    const telegram: TelegramSettings = prefs.telegram ?? {};

    const envOverrides: string[] = [];
    if (process.env.TELEGRAM_BOT_TOKEN) envOverrides.push('botToken');
    if (process.env.TELEGRAM_CHAT_ID) envOverrides.push('chatId');

    const effectiveBotToken = telegram.botToken ?? config.telegram.botToken;
    const effectiveChatId = telegram.chatId ?? config.telegram.chatId;

    const hasBotToken = !!effectiveBotToken;
    const hasChatId = !!effectiveChatId;
    const enabled = (telegram.enabled ?? false) && hasBotToken && hasChatId;

    return {
      maskedBotToken: effectiveBotToken
        ? '••••••••' + effectiveBotToken.slice(-4)
        : '',
      chatId: effectiveChatId,
      enabled,
      baseUrl: telegram.baseUrl ?? '',
      notifyPermission: telegram.notifyPermission ?? true,
      notifyComplete: telegram.notifyComplete ?? true,
      notifyError: telegram.notifyError ?? true,
      notifyBackup: telegram.notifyBackup ?? true,
      alwaysNotify: telegram.alwaysNotify ?? false,
      envOverrides,
      hasBotToken,
      hasChatId,
    };
  }

  /**
   * Updates Telegram settings in preferences.json.
   * null values remove the field from preferences (reverts to env var).
   */
  async updateTelegramSettings(update: UpdateTelegramSettingsRequest): Promise<TelegramSettingsApiResponse> {
    // Whole merge under the write lock — the old read-then-write pair could
    // overwrite a concurrent telegram change made between its two steps.
    await this.updateObjectField('telegram', (current) => {
      const merged: Record<string, unknown> = { ...(current ?? {}) };
      for (const [key, value] of Object.entries(update)) {
        if (value === null) {
          delete merged[key];
        } else if (value !== undefined) {
          merged[key] = value;
        }
      }
      return Object.keys(merged).length > 0 ? (merged as TelegramSettings) : undefined;
    });

    return this.getTelegramSettings();
  }
}

export const preferencesService = new PreferencesService();
