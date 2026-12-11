/**
 * RU-13.3 v2 verdict findings (Story 65.4) in the notification service itself — numbered as
 * in docs/code-review/RU-13.3.verdict.v2.md:
 *  #9  a boot read that failed once no longer leaves the constructor's stand-ins in force;
 *  #19 web push links are in-app paths, never the Telegram base URL's origin;
 *  #22 conversation notices link the conversation;
 *  #24 a schedule firing's notice names the firing; #25 an error notice tells the fallback;
 *  #6·#7·#8·#26·#27 the new events' notices — switch, words and link;
 *  #32 a conversation run's run notices link its conversation;
 *  #34 a time in a notice names the server's zone.
 * Each test loads a fresh service (the module keeps one instance per process).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { EngineFallbackEvent } from '@hammoc/shared';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

vi.mock('../../config/index.js', () => ({
  config: { telegram: { botToken: '', chatId: '', enabled: false } },
}));

const mockReadPreferences = vi.fn();
vi.mock('../preferencesService.js', () => ({
  preferencesService: {
    readPreferences: () => mockReadPreferences(),
    readPreferencesStrict: () => mockReadPreferences(),
  },
}));

vi.mock('../webPushService.js', () => ({
  webPushService: { sendPush: vi.fn().mockResolvedValue({ sent: 1, failed: 0 }) },
}));

const BASE_URL = 'https://public.example.com';
const PREFS = {
  telegram: { enabled: true, botToken: 'tok', chatId: '42', baseUrl: BASE_URL },
  webPush: { enabled: true },
};

async function fresh() {
  vi.resetModules();
  const { notificationService } = await import('../notificationService.js');
  const { webPushService } = await import('../webPushService.js');
  return { svc: notificationService, push: vi.mocked(webPushService.sendPush) };
}

/** The Telegram text of the n-th send. */
const telegramText = (n = 0): string => JSON.parse(mockFetch.mock.calls[n][1].body as string).text as string;

describe('RU-13.3 v2 — notification service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPreferences.mockResolvedValue(PREFS);
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('#9 a failed boot read', () => {
    it('is read again before the next notice instead of sending on the stand-ins', async () => {
      const { svc, push } = await fresh();
      mockReadPreferences.mockRejectedValueOnce(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
      await svc.reload(); // the boot reload, while preferences.json is locked
      await svc.notifyError('s1', 'boom');
      expect(mockFetch).toHaveBeenCalledTimes(1); // Telegram — the stand-ins had it off
      expect(push).toHaveBeenCalledTimes(1); // web push — off in the stand-ins
    });

    it('is retried on its own a little later', async () => {
      vi.useFakeTimers();
      const { svc } = await fresh();
      mockReadPreferences.mockRejectedValueOnce(new Error('EBUSY'));
      await svc.reload();
      expect(mockReadPreferences).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockReadPreferences).toHaveBeenCalledTimes(2);
    });
  });

  it('#19 web push links stay in-app when a base URL is set', async () => {
    const { svc, push } = await fresh();
    await svc.reload();
    await svc.notifyLimitAutoResume({ status: 'skipped', cause: { code: 'unresolved' } });
    await svc.notifyDiskSpace({ label: 'C:', level: 'low', freeBytes: 1, thresholdBytes: 2 });
    await svc.notifyError('s1', 'boom');
    for (const call of push.mock.calls) expect(call[0].url?.startsWith('/')).toBe(true);
  });

  describe('#22 conversation notices link the conversation', () => {
    const path = '/project/my-proj/session/s1';
    it('input required', async () => {
      const { svc, push } = await fresh();
      await svc.notifyInputRequired('s1', 'Bash', 'Bash', { projectSlug: 'my-proj' });
      expect(push.mock.calls[0][0].url).toBe(path);
      expect(telegramText()).toContain(`${BASE_URL}${path}`);
    });
    it('complete', async () => {
      const { svc, push } = await fresh();
      await svc.notifyComplete('s1', 'answer', 'question', { projectSlug: 'my-proj' });
      expect(push.mock.calls[0][0].url).toBe(path);
      expect(telegramText()).toContain(`${BASE_URL}${path}`);
    });
    it('error', async () => {
      const { svc, push } = await fresh();
      await svc.notifyError('s1', 'boom', { projectSlug: 'my-proj' });
      expect(push.mock.calls[0][0].url).toBe(path);
      expect(telegramText()).toContain(`${BASE_URL}${path}`);
    });
  });

  it('#24 a schedule firing\'s notice names the firing', async () => {
    const { svc, push } = await fresh();
    await svc.notifyComplete('s1', 'done', undefined, { projectSlug: 'p', schedule: { promptHead: 'nightly report', fireAt: Date.UTC(2026, 9, 27, 9) } });
    expect(telegramText()).toContain("Scheduled prompt 'nightly report'");
    expect(push.mock.calls[0][0].body).toContain("Scheduled prompt 'nightly report'");
  });

  describe('#25 an error notice tells what the engine fallback did', () => {
    const base: Omit<EngineFallbackEvent, 'outcome'> = {
      sessionId: 's1', projectSlug: 'p', fromProvider: 'claude', toProvider: 'codex', reason: 'error',
    };
    it('moved — says so and links the new conversation', async () => {
      const { svc, push } = await fresh();
      await svc.notifyError('s1', 'boom', { projectSlug: 'p', fallback: { ...base, outcome: 'moved', toSessionId: 'thread-9' } });
      expect(telegramText()).toContain('went on to a Codex conversation');
      expect(push.mock.calls[0][0].url).toBe('/project/p/session/thread-9');
      expect(push.mock.calls[0][0].body).toContain('Codex');
    });
    it('skipped — says why and links the failed conversation', async () => {
      const { svc, push } = await fresh();
      await svc.notifyError('s1', 'boom', { projectSlug: 'p', fallback: { ...base, outcome: 'skipped', skipReason: 'tools-ran' } });
      expect(telegramText()).toContain('tools had already run');
      expect(push.mock.calls[0][0].url).toBe('/project/p/session/s1');
    });
  });

  describe('new events', () => {
    it('#6 run finished — the complete switch, linked to the runner hub', async () => {
      const { svc, push } = await fresh();
      await svc.notifyRunnerFinished({ projectSlug: 'p', instanceId: 'i1', runName: 'nightly' });
      expect(push.mock.calls[0][0].url).toBe('/project/p/runner');
      expect(telegramText()).toContain("'nightly' finished");

      mockReadPreferences.mockResolvedValue({ ...PREFS, telegram: { ...PREFS.telegram, notifyComplete: false } });
      await svc.reload();
      await svc.notifyRunnerFinished({ projectSlug: 'p', instanceId: 'i1', runName: 'nightly' });
      expect(push).toHaveBeenCalledTimes(1);
    });

    it('#6 run error-paused — the error switch, its reason, linked to the instance', async () => {
      const { svc, push } = await fresh();
      await svc.notifyRunnerErrorPause({ projectSlug: 'p', instanceId: 'i1', runName: 'nightly', reason: 'SCRIPT_ERROR: x is not defined' });
      expect(push.mock.calls[0][0].url).toBe('/project/p/runner/i1');
      expect(telegramText()).toContain('x is not defined');
    });

    it('#32 a conversation run\'s end and error stop link its conversation, both channels', async () => {
      const { svc, push } = await fresh();
      await svc.notifyRunnerFinished({ projectSlug: 'p', instanceId: 'i1', runName: 'session', sessionId: 's1' });
      await svc.notifyRunnerErrorPause({ projectSlug: 'p', instanceId: 'i1', runName: 'session', reason: 'boom', sessionId: 's1' });
      expect(push.mock.calls.map((c) => [c[0].url, c[0].tag])).toEqual([
        ['/project/p/session/s1', 'runner-finished-i1'],
        ['/project/p/session/s1', 'runner-error-i1'],
      ]);
      expect(telegramText(0)).toContain(`🔗 ${BASE_URL}/project/p/session/s1`);
      expect(telegramText(1)).toContain(`🔗 ${BASE_URL}/project/p/session/s1`);
    });

    it('#7 a booked prompt that did not run — linked to where it was meant to run', async () => {
      const { svc, push } = await fresh();
      await svc.notifyScheduleFailed({
        target: { kind: 'session', sessionId: 's1', projectSlug: 'p', workingDirectory: '/w' },
        promptHead: 'nightly report',
        cause: { code: 'session-gone' },
      });
      await svc.notifyScheduleFailed({
        target: { kind: 'new-session', projectSlug: 'p', workingDirectory: '/w' },
        promptHead: 'nightly report',
        cause: { code: 'session-spawn-failed', detail: 'boom' },
      });
      expect(push.mock.calls.map((c) => c[0].url)).toEqual(['/project/p/session/s1', '/project/p']);
      expect(telegramText(0)).toContain("'nightly report' did not run: the conversation it was meant for no longer exists.");
    });

    it('#8 the Claude login deadline — soon and past', async () => {
      const { svc, push } = await fresh();
      await svc.notifyClaudeSessionDeadline({ expiresAt: Date.now() + 3_600_000, expired: false });
      await svc.notifyClaudeSessionDeadline({ expiresAt: Date.now() - 3_600_000, expired: true });
      expect(push.mock.calls[0][0].url).toBe('/settings/account');
      expect(telegramText(0)).toContain('Claude Login Ends Soon');
      expect(telegramText(1)).toContain('Claude Login Has Ended');
    });

    it('#26 a backup secret card waits — the permission switch, linked to the conversation', async () => {
      const { svc, push } = await fresh();
      await svc.notifyBackupSetupInput({ sessionId: 's1', projectSlug: 'p' });
      expect(push.mock.calls[0][0].url).toBe('/project/p/session/s1');
      mockReadPreferences.mockResolvedValue({ ...PREFS, telegram: { ...PREFS.telegram, notifyPermission: false } });
      await svc.reload();
      await svc.notifyBackupSetupInput({ sessionId: 's1', projectSlug: 'p' });
      expect(push).toHaveBeenCalledTimes(1);
    });

    it('#27 runs a restart could not restore — linked to the runner hub', async () => {
      const { svc, push } = await fresh();
      await svc.notifyRunnerRestoreFailed({ projectSlug: 'p', count: 2 });
      expect(push.mock.calls[0][0].url).toBe('/project/p/runner');
      expect(telegramText()).toContain('2 runner(s) could not be restored');
    });
  });

  describe("#34 a time in a notice names the server's zone", () => {
    const AT = Date.UTC(2026, 10, 16, 11, 18, 26);
    // Before: the time went out in the server's zone with no zone named.
    const label = () => `(server time — ${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
    const bodies = (push: Awaited<ReturnType<typeof fresh>>['push']) => [telegramText(), push.mock.calls[0][0].body as string];

    it('a schedule firing', async () => {
      const { svc, push } = await fresh();
      await svc.notifyComplete('s1', 'done', undefined, { projectSlug: 'p', schedule: { promptHead: 'nightly report', fireAt: AT } });
      for (const text of bodies(push)) expect(text).toContain(label());
    });
    it('a usage-limit auto-resume booking', async () => {
      const { svc, push } = await fresh();
      await svc.notifyLimitAutoResume({ status: 'scheduled', fireAt: AT });
      for (const text of bodies(push)) expect(text).toContain(label());
    });
    it('the Claude login deadline', async () => {
      const { svc, push } = await fresh();
      await svc.notifyClaudeSessionDeadline({ expiresAt: AT, expired: false });
      for (const text of bodies(push)) expect(text).toContain(label());
    });
    it('a mass-loss interval names the zone once, after the range', async () => {
      const { svc, push } = await fresh();
      await svc.notifyMassLoss({ removed: 9, fromTime: AT - 3_600_000, toTime: AT });
      for (const text of bodies(push)) expect(text.split(label()).length - 1).toBe(1);
    });
    it('the failed loss check', async () => {
      const { svc, push } = await fresh();
      await svc.notifyLossDetectionFailed(AT);
      for (const text of bodies(push)) expect(text).toContain(label());
    });
  });
});
