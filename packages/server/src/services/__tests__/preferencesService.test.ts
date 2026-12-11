/**
 * PreferencesService Tests
 * Story 10.2: defaults, merge semantics, env var overrides — plus the durability
 * hardening added after a real-world reset: atomic writes, corrupt-file quarantine,
 * and transient-read-error behaviour.
 *
 * This suite used to spy on `fs` with -Once queues; any call-count drift fell through
 * to the REAL `~/.hammoc/preferences.json`. The service now honours
 * `HAMMOC_HOME_OVERRIDE`, so the suite exercises the real read/write paths inside a
 * per-test temp home (the 49.x isolation discipline).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_PREFERENCES } from '@hammoc/shared';
import { preferencesService } from '../preferencesService.js';

describe('PreferencesService', () => {
  let tmpHome: string;
  const prefsPath = () => path.join(tmpHome, '.hammoc', 'preferences.json');
  const prefsDir = () => path.join(tmpHome, '.hammoc');

  const seedFile = async (body: unknown) => {
    await fs.mkdir(prefsDir(), { recursive: true });
    await fs.writeFile(
      prefsPath(),
      typeof body === 'string' ? body : JSON.stringify(body, null, 2),
      'utf-8',
    );
  };
  const readFileJson = async () =>
    JSON.parse(await fs.readFile(prefsPath(), 'utf-8')) as Record<string, unknown>;

  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'prefs-svc-home-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    delete process.env.CHAT_TIMEOUT_MS;
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    vi.restoreAllMocks();
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  describe('home isolation', () => {
    it('writes under the override, not the real home', async () => {
      await preferencesService.readPreferences();
      await expect(fs.stat(prefsPath())).resolves.toBeTruthy();
    });
  });

  describe('readPreferences', () => {
    it('TC-S1: creates file with defaults when file does not exist', async () => {
      const prefs = await preferencesService.readPreferences();

      expect(prefs.theme).toBe('dark');
      expect(prefs.defaultModel).toBe('');
      expect(prefs.permissionMode).toBe('auto');
      expect(prefs.chatTimeoutMs).toBe(300000);
      expect(await readFileJson()).toEqual(DEFAULT_PREFERENCES);
    });

    it('TC-S2: reads existing preferences correctly', async () => {
      await seedFile({ theme: 'light', defaultModel: 'opus', chatTimeoutMs: 60000 });

      const prefs = await preferencesService.readPreferences();

      expect(prefs.theme).toBe('light');
      expect(prefs.defaultModel).toBe('opus');
      expect(prefs.chatTimeoutMs).toBe(60000);
    });

    it('Story 59.2: a saved runnerUserReplyWait (retired setting) neither breaks the read nor is erased by a write', async () => {
      await seedFile({ theme: 'light', runnerUserReplyWait: 'conversation', runnerUserSpawn: 'separate' });

      const prefs = await preferencesService.readPreferences();
      expect(prefs.theme).toBe('light');
      expect(prefs.runnerUserSpawn).toBe('separate');

      await preferencesService.writePreferences({ chatTimeoutMs: 60000 });
      expect(await readFileJson()).toMatchObject({ runnerUserReplyWait: 'conversation', chatTimeoutMs: 60000 });
    });

    it('TC-S3: partial update merges with existing values', async () => {
      await seedFile({ theme: 'dark', defaultModel: 'opus' });

      const result = await preferencesService.writePreferences({ chatTimeoutMs: 60000 });

      expect(result.theme).toBe('dark');
      expect(result.defaultModel).toBe('opus');
      expect(result.chatTimeoutMs).toBe(60000);
      expect(await readFileJson()).toEqual({
        theme: 'dark',
        defaultModel: 'opus',
        chatTimeoutMs: 60000,
      });
    });
  });

  describe('durability — the reset class of bugs', () => {
    it('an unparseable file is quarantined, not silently replaced', async () => {
      await seedFile('{ this is not json');

      const prefs = await preferencesService.readPreferences();

      expect(prefs.theme).toBe('dark'); // served defaults
      expect(await readFileJson()).toEqual(DEFAULT_PREFERENCES); // regenerated
      const entries = await fs.readdir(prefsDir());
      const quarantined = entries.filter((name) => name.startsWith('preferences.json.corrupt-'));
      expect(quarantined).toHaveLength(1);
      // The original content survives for manual recovery.
      const preserved = await fs.readFile(path.join(prefsDir(), quarantined[0]!), 'utf-8');
      expect(preserved).toBe('{ this is not json');
    });

    it('a transient read error serves defaults WITHOUT touching the file', async () => {
      await seedFile({ theme: 'light', customSystemPrompt: 'keep me' });
      vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
        Object.assign(new Error('resource busy'), { code: 'EBUSY' }),
      );

      const prefs = await preferencesService.readPreferences();

      expect(prefs.theme).toBe('dark'); // in-memory defaults for this call only
      // The file was NOT rewritten — the pre-fix behaviour was to reset it here.
      expect(await readFileJson()).toEqual({ theme: 'light', customSystemPrompt: 'keep me' });
    });

    it('a transient read error ABORTS a write instead of merging into defaults', async () => {
      await seedFile({ theme: 'light', customSystemPrompt: 'keep me' });
      vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
        Object.assign(new Error('resource busy'), { code: 'EBUSY' }),
      );

      await expect(preferencesService.writePreferences({ theme: 'dark' })).rejects.toThrow(
        'resource busy',
      );
      expect(await readFileJson()).toEqual({ theme: 'light', customSystemPrompt: 'keep me' });
    });

    it('RU-13.1 v2 #7: a UTF-8 BOM file is read as the JSON it is, not quarantined', async () => {
      await seedFile('﻿' + JSON.stringify({ theme: 'light', customSystemPrompt: 'keep me' }));

      const prefs = await preferencesService.readPreferences();

      expect(prefs.theme).toBe('light');
      expect(prefs.customSystemPrompt).toBe('keep me');
      const entries = await fs.readdir(prefsDir());
      expect(entries.filter((name) => name.startsWith('preferences.json.corrupt-'))).toHaveLength(0);
    });

    it('RU-13.1 v2 #4: seeding defaults for a missing file cannot overwrite a concurrent first save', async () => {
      // Hold the defaults write (the only payload without displayName) until the save has landed.
      const realWriteFile = fs.writeFile.bind(fs);
      let releaseDefaults!: () => void;
      const defaultsGate = new Promise<void>((resolve) => { releaseDefaults = resolve; });
      const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation((async (...args: Parameters<typeof fs.writeFile>) => {
        if (!String(args[1]).includes('displayName')) await defaultsGate;
        return realWriteFile(...args);
      }) as typeof fs.writeFile);

      const read = preferencesService.readPreferences();
      await vi.waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1)); // seed write in flight
      const save = preferencesService.writePreferences({ displayName: 'Ada' });
      // Let the save run as far as it can before the seed finishes.
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseDefaults();
      await Promise.all([read, save]);

      expect((await readFileJson()).displayName).toBe('Ada');
    });

    it('writes are atomic: no temp droppings, content lands whole', async () => {
      await seedFile({ theme: 'light' });

      await preferencesService.writePreferences({ defaultModel: 'opus' });

      const entries = await fs.readdir(prefsDir());
      expect(entries.filter((name) => name.startsWith('preferences.json.tmp-'))).toHaveLength(0);
      expect(await readFileJson()).toEqual({ theme: 'light', defaultModel: 'opus' });
    });
  });

  describe('defaultEffort round-trip (Story 26.1)', () => {
    it('TC-S5: defaultEffort persists through write and read cycle', async () => {
      await seedFile({ theme: 'dark' });

      const result = await preferencesService.writePreferences({ defaultEffort: 'medium' });

      expect(result.defaultEffort).toBe('medium');
      expect(result.theme).toBe('dark');
      expect((await readFileJson()).defaultEffort).toBe('medium');
    });

    it('TC-S6: defaultEffort is included in readPreferences when stored', async () => {
      await seedFile({ theme: 'dark', defaultEffort: 'low' });

      const prefs = await preferencesService.readPreferences();

      expect(prefs.defaultEffort).toBe('low');
    });

    it('TC-S7: defaultEffort is undefined when not stored', async () => {
      await seedFile({ theme: 'dark' });

      const prefs = await preferencesService.readPreferences();

      expect(prefs.defaultEffort).toBeUndefined();
    });
  });

  // Story 44.2: defaultProvider rides the wholesale merge with zero route/service
  // changes — these tests pin that contract (Task 2.4: type-only server change).
  describe('defaultProvider round-trip (Story 44.2)', () => {
    it('defaultProvider persists through write and read cycle', async () => {
      await seedFile({ theme: 'dark' });

      const result = await preferencesService.writePreferences({ defaultProvider: 'codex' });

      expect(result.defaultProvider).toBe('codex');
      expect(result.theme).toBe('dark');
      expect((await readFileJson()).defaultProvider).toBe('codex');
    });

    it('defaultProvider is included in readPreferences when stored', async () => {
      await seedFile({ theme: 'dark', defaultProvider: 'codex' });

      const prefs = await preferencesService.readPreferences();

      expect(prefs.defaultProvider).toBe('codex');
    });

    it('defaultProvider is undefined when not stored (absence = chain fallback, no DEFAULT_PREFERENCES entry)', async () => {
      await seedFile({ theme: 'dark' });

      const prefs = await preferencesService.readPreferences();

      expect(prefs.defaultProvider).toBeUndefined();
    });
  });

  // Story 44.3: the four codexDefault* fields ride the same wholesale merge
  // (null=delete) with ZERO route/service changes — pinned here (Task 2.4).
  describe('codexDefault* round-trip (Story 44.3)', () => {
    it('all four codex fields persist through a write cycle', async () => {
      await seedFile({ theme: 'dark' });

      const result = await preferencesService.writePreferences({
        codexDefaultModel: 'gpt-5.6-codex',
        codexDefaultEffort: 'high',
        codexDefaultApprovalPolicy: 'on-request',
        codexDefaultSandboxPolicy: 'read-only',
      });

      expect(result.codexDefaultModel).toBe('gpt-5.6-codex');
      expect(result.codexDefaultEffort).toBe('high');
      expect(result.codexDefaultApprovalPolicy).toBe('on-request');
      expect(result.codexDefaultSandboxPolicy).toBe('read-only');

      const written = await readFileJson();
      expect(written.codexDefaultModel).toBe('gpt-5.6-codex');
      expect(written.codexDefaultSandboxPolicy).toBe('read-only');
    });

    it('null deletes a codex field (absence restored) and leaves siblings intact', async () => {
      await seedFile({
        theme: 'dark',
        codexDefaultModel: 'gpt-5.6-codex',
        codexDefaultApprovalPolicy: 'never',
      });

      const result = await preferencesService.writePreferences({
        codexDefaultModel: null as unknown as undefined,
      });

      expect(result.codexDefaultModel).toBeUndefined();
      expect(result.codexDefaultApprovalPolicy).toBe('never');

      const written = await readFileJson();
      expect('codexDefaultModel' in written).toBe(false);
      expect(written.codexDefaultApprovalPolicy).toBe('never');
    });

    it('codex fields are undefined when not stored (no DEFAULT_PREFERENCES entry — absence = chain fallback)', async () => {
      await seedFile({ theme: 'dark' });

      const prefs = await preferencesService.readPreferences();

      expect(prefs.codexDefaultModel).toBeUndefined();
      expect(prefs.codexDefaultEffort).toBeUndefined();
      expect(prefs.codexDefaultApprovalPolicy).toBeUndefined();
      expect(prefs.codexDefaultSandboxPolicy).toBeUndefined();
    });
  });

  describe('getEffectivePreferences', () => {
    it('TC-S4: env var overrides file value for chatTimeoutMs', async () => {
      await seedFile({ theme: 'dark', chatTimeoutMs: 300000 });
      process.env.CHAT_TIMEOUT_MS = '120000';

      const prefs = await preferencesService.getEffectivePreferences();

      expect(prefs.chatTimeoutMs).toBe(120000);
    });

    it('returns file value when no env var is set', async () => {
      await seedFile({ theme: 'dark', chatTimeoutMs: 180000 });

      const prefs = await preferencesService.getEffectivePreferences();

      expect(prefs.chatTimeoutMs).toBe(180000);
    });
  });

  // RU-13 fix: concurrent writes must serialize (no lost update).
  describe('concurrent write serialization', () => {
    it('two parallel writes of different keys both survive', async () => {
      await seedFile({ theme: 'dark' });

      await Promise.all([
        preferencesService.writePreferences({ displayName: 'Ada' }),
        preferencesService.writePreferences({ defaultModel: 'opus' }),
      ]);

      const onDisk = await readFileJson();
      // Without the lock, the slower write would clobber the faster one's key.
      expect(onDisk.displayName).toBe('Ada');
      expect(onDisk.defaultModel).toBe('opus');
      expect(onDisk.theme).toBe('dark');
    });

    it('expect sees the values a queued write already saved, and its throw saves nothing (RU-05.3 v2 #5)', async () => {
      await seedFile({ permissionMode: 'bypassPermissions' });

      const seen: unknown[] = [];
      const [, guarded] = await Promise.allSettled([
        preferencesService.writePreferences({ permissionMode: 'plan' }),
        preferencesService.writePreferences({ permissionMode: 'acceptEdits' }, (existing) => {
          seen.push(existing.permissionMode);
          if (existing.permissionMode !== 'bypassPermissions') throw new Error('changed meanwhile');
        }),
      ]);

      expect(seen).toEqual(['plan']);
      expect(guarded.status).toBe('rejected');
      expect((await readFileJson()).permissionMode).toBe('plan');
    });

    it('updateObjectField merges atomically under the same lock', async () => {
      await seedFile({ theme: 'dark' });

      await Promise.all([
        preferencesService.updateObjectField('webPush', (c) => ({ ...c, enabled: true })),
        preferencesService.writePreferences({ displayName: 'Grace' }),
      ]);

      const onDisk = await readFileJson();
      expect((onDisk.webPush as { enabled?: boolean }).enabled).toBe(true);
      expect(onDisk.displayName).toBe('Grace');
    });
  });

  // RU-13 fix: the strict read throws on a transient error instead of masking
  // it as defaults (notificationService.reload must not cache "all disabled").
  describe('readPreferencesStrict', () => {
    it('returns defaults when no file exists (first run)', async () => {
      const prefs = await preferencesService.readPreferencesStrict();
      expect(prefs.theme).toBe(DEFAULT_PREFERENCES.theme);
    });

    it('returns the persisted file when present', async () => {
      await seedFile({ theme: 'light', language: 'ko' });
      const prefs = await preferencesService.readPreferencesStrict();
      expect(prefs.theme).toBe('light');
      expect(prefs.language).toBe('ko');
    });

    it('THROWS on a transient read error rather than answering defaults', async () => {
      await seedFile({ theme: 'light' });
      const spy = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(
        Object.assign(new Error('resource busy'), { code: 'EBUSY' }),
      );
      await expect(preferencesService.readPreferencesStrict()).rejects.toThrow();
      spy.mockRestore();
    });
  });
});
