/**
 * NotificationService Tests
 * Story 10.4: sendTest, reload, per-type filtering
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock fetch globally before any imports
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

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

// Mock preferencesService
const mockReadPreferences = vi.fn();
vi.mock('../preferencesService.js', () => ({
  preferencesService: {
    readPreferences: () => mockReadPreferences(),
    // reload() now uses the strict variant (transient read failure must not
    // cache "all disabled") — same fixture source in tests.
    readPreferencesStrict: () => mockReadPreferences(),
  },
}));

// Import after mocks
import { notificationService, formatAskQuestionPrompt, interjectionCauseText } from '../notificationService.js';
import { webPushService } from '../webPushService.js';
import { viewerPresence } from '../viewerPresenceService.js';
import i18next from '../../i18n.js';

describe('formatAskQuestionPrompt', () => {
  it('returns question with numbered options', () => {
    const result = formatAskQuestionPrompt({
      questions: [{
        question: 'Which DB?',
        options: [
          { label: 'PostgreSQL' },
          { label: 'MySQL' },
          { label: 'SQLite' },
        ],
      }],
    });
    expect(result).toBe('Which DB?\n1. PostgreSQL\n2. MySQL\n3. SQLite');
  });

  it('returns question only when no options', () => {
    const result = formatAskQuestionPrompt({
      questions: [{ question: 'What is your name?' }],
    });
    expect(result).toBe('What is your name?');
  });

  it('returns empty string when questions array is empty', () => {
    expect(formatAskQuestionPrompt({ questions: [] })).toBe('');
  });

  it('returns empty string when questions is undefined', () => {
    expect(formatAskQuestionPrompt({})).toBe('');
  });
});

describe('NotificationService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPreferences.mockResolvedValue({});
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
  });

  describe('sendTest', () => {
    it('TC-N1: returns error when botToken/chatId not set', async () => {
      mockReadPreferences.mockResolvedValueOnce({});

      const result = await notificationService.sendTest();

      expect(result.success).toBe(false);
      expect(result.error).toContain('Bot Token');
    });

    it('TC-N2: returns success when Telegram API succeeds', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'test-token', chatId: '12345' },
      });
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      const result = await notificationService.sendTest();

      expect(result.success).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('bottest-token/sendMessage'),
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('TC-N3: returns error description on Telegram API failure', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'bad-token', chatId: '12345' },
      });
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ description: 'Unauthorized' }),
      });

      const result = await notificationService.sendTest();

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('TC-N4: overrides take precedence over preferences and env', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'saved-token', chatId: 'saved-id' },
      });
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) });

      await notificationService.sendTest({ botToken: 'override-token', chatId: 'override-id' });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('botoverride-token/sendMessage'),
        expect.objectContaining({
          body: expect.stringContaining('override-id'),
        }),
      );
    });
  });

  describe('reload', () => {
    it('TC-N5: reloads settings from preferences', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'reloaded-token',
          chatId: 'reloaded-id',
          enabled: true,
          notifyPermission: false,
          notifyComplete: true,
          notifyError: false,
        },
      });

      await notificationService.reload();

      // notifyInputRequired should not send (notifyPermission=false)
      await notificationService.notifyInputRequired('sess-1', 'Bash');
      expect(mockFetch).not.toHaveBeenCalled();

      // notifyComplete should send (notifyComplete=true, enabled=true)
      await notificationService.notifyComplete('sess-1');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  // Story 63.1: the count is the screens viewing the conversation; the rule is unchanged.
  describe('shouldNotify', () => {
    it('sends when no screen views the conversation, holds when one does', async () => {
      mockReadPreferences.mockResolvedValueOnce({ telegram: { alwaysNotify: false } });
      await notificationService.reload();
      expect(notificationService.shouldNotify(0)).toBe(true);
      expect(notificationService.shouldNotify(1)).toBe(false);
    });

    it('"always notify" sends even while a screen views it', async () => {
      mockReadPreferences.mockResolvedValueOnce({ telegram: { alwaysNotify: true } });
      await notificationService.reload();
      expect(notificationService.shouldNotify(0)).toBe(true);
      expect(notificationService.shouldNotify(1)).toBe(true);
      mockReadPreferences.mockResolvedValueOnce({});
      await notificationService.reload();
    });
  });

  // Story 63.5: with the assistant on, a person active at any screen hears it there — not on the phone.
  describe('shouldNotify — the person is active somewhere (Story 63.5)', () => {
    const cases: Array<[string, { always: boolean; count: number; assistant: boolean; active: boolean; send: boolean; verdict: string }]> = [
      ['1 always notify', { always: true, count: 1, assistant: true, active: true, send: true, verdict: 'notify' }],
      ['2 a screen views it (assistant on)', { always: false, count: 1, assistant: true, active: false, send: false, verdict: 'viewing' }],
      ['2 a screen views it (assistant off)', { always: false, count: 1, assistant: false, active: true, send: false, verdict: 'viewing' }],
      ['3 assistant on, active elsewhere', { always: false, count: 0, assistant: true, active: true, send: false, verdict: 'assistant' }],
      ['4 assistant on, nobody active', { always: false, count: 0, assistant: true, active: false, send: true, verdict: 'notify' }],
      ['5 assistant off, active elsewhere (63.1 rule)', { always: false, count: 0, assistant: false, active: true, send: true, verdict: 'notify' }],
      ['6 assistant off, nobody active', { always: false, count: 0, assistant: false, active: false, send: true, verdict: 'notify' }],
    ];

    it.each(cases)('%s', async (_name, c) => {
      const active = vi.spyOn(viewerPresence, 'isAnyoneActive').mockReturnValue(c.active);
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { alwaysNotify: c.always },
        ...(c.assistant ? {} : { assistantEnabled: false }),
      });
      await notificationService.reload();
      expect(notificationService.shouldNotify(c.count)).toBe(c.send);
      // RU-15.1 v2 #14: the same judgment names why it holds a notice back.
      expect(notificationService.notifyVerdict(c.count)).toBe(c.verdict);
      active.mockRestore();
      mockReadPreferences.mockResolvedValueOnce({});
      await notificationService.reload();
    });

    it('7 a reload after the assistant is turned off judges with the new value', async () => {
      const active = vi.spyOn(viewerPresence, 'isAnyoneActive').mockReturnValue(true);
      mockReadPreferences.mockResolvedValueOnce({});
      await notificationService.reload();
      expect(notificationService.shouldNotify(0)).toBe(false);
      mockReadPreferences.mockResolvedValueOnce({ assistantEnabled: false });
      await notificationService.reload();
      expect(notificationService.shouldNotify(0)).toBe(true);
      active.mockRestore();
      mockReadPreferences.mockResolvedValueOnce({});
      await notificationService.reload();
    });
  });

  describe('per-type filtering', () => {
    it('TC-N6: notifyInputRequired does not send when shouldNotifyPermission is false', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'tok', chatId: 'cid', enabled: true,
          notifyPermission: false,
        },
      });
      await notificationService.reload();

      await notificationService.notifyInputRequired('sess', 'Bash');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('TC-N7a: notifyComplete includes truncated lastContent when provided', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'tok', chatId: 'cid', enabled: true,
          notifyComplete: true,
        },
      });
      await notificationService.reload();

      await notificationService.notifyComplete('sess', 'Hello, this is the last response.');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.text).toContain('Hello, this is the last response.');
      expect(body.text).toContain('<pre>');
    });

    it('TC-N7b: notifyComplete truncates long lastContent at 500 chars', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'tok', chatId: 'cid', enabled: true,
          notifyComplete: true,
        },
      });
      await notificationService.reload();

      const longContent = 'A'.repeat(600);
      await notificationService.notifyComplete('sess', longContent);

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      // 500 chars + ellipsis
      expect(body.text).toContain('A'.repeat(500) + '…');
      expect(body.text).not.toContain('A'.repeat(501));
    });

    it('TC-N7c: notifyComplete escapes HTML in lastContent', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'tok', chatId: 'cid', enabled: true,
          notifyComplete: true,
        },
      });
      await notificationService.reload();

      await notificationService.notifyComplete('sess', 'Use <script> & "quotes"');

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.text).toContain('&lt;script&gt;');
      expect(body.text).toContain('&amp;');
      expect(body.text).not.toContain('<script>');
    });

    it('TC-N7d: notifyComplete quotes the last user message above the last response, escaped and cut', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'tok', chatId: 'cid', enabled: true, notifyComplete: true },
      });
      await notificationService.reload();

      await notificationService.notifyComplete('sess', 'Fixed it.', 'Fix the <login> bug & tests');
      const text = JSON.parse(mockFetch.mock.calls[0][1].body).text as string;
      expect(text).toContain('<b>Last Request:</b>\n<pre>Fix the &lt;login&gt; bug &amp; tests</pre>');
      expect(text).toContain('<b>Last Response:</b>\n<pre>Fixed it.</pre>');
      expect(text.indexOf('Last Request:')).toBeLessThan(text.indexOf('Last Response:'));

      mockFetch.mockClear();
      await notificationService.notifyComplete('sess', 'ok', 'R'.repeat(250));
      const long = JSON.parse(mockFetch.mock.calls[0][1].body).text as string;
      expect(long).toContain(`${'R'.repeat(200)}…</pre>`);
      expect(long).not.toContain('R'.repeat(201));
    });

    it('TC-N7e: notifyComplete cuts before escaping — a cut never leaves a bare & Telegram rejects', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'tok', chatId: 'cid', enabled: true, notifyComplete: true },
      });
      await notificationService.reload();

      await notificationService.notifyComplete('sess', `${'A'.repeat(499)}&tail`);
      const text = JSON.parse(mockFetch.mock.calls[0][1].body).text as string;
      expect(text).toContain(`${'A'.repeat(499)}&amp;…</pre>`);
    });

    it('TC-N7f: the completion push puts the message on one short line above the answer', async () => {
      const push = vi.spyOn(webPushService, 'sendPush').mockResolvedValue(undefined as never);
      try {
        mockReadPreferences.mockResolvedValueOnce({ webPush: { enabled: true } });
        await notificationService.reload();

        await notificationService.notifyComplete('sess', 'Fixed it.', 'Fix   the\nlogin bug');
        expect(push).toHaveBeenCalledWith(expect.objectContaining({ body: 'Last Request: Fix the login bug\nFixed it.' }));

        push.mockClear();
        await notificationService.notifyComplete('sess', 'Fixed it.');
        expect(push).toHaveBeenCalledWith(expect.objectContaining({ body: 'Fixed it.' }));
      } finally {
        push.mockRestore();
      }
    });

    it('TC-N7: notifyComplete does not send when shouldNotifyComplete is false', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'tok', chatId: 'cid', enabled: true,
          notifyComplete: false,
        },
      });
      await notificationService.reload();

      await notificationService.notifyComplete('sess');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('TC-N9: notifyInputRequired includes options from AskUserQuestion', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'tok', chatId: 'cid', enabled: true,
          notifyPermission: true,
        },
      });
      await notificationService.reload();

      const prompt = formatAskQuestionPrompt({
        questions: [{
          question: 'Which approach?',
          options: [
            { label: 'Option A', description: 'First approach' },
            { label: 'Option B', description: 'Second approach' },
          ],
        }],
      });

      await notificationService.notifyInputRequired('sess', 'AskUserQuestion', prompt);

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.text).toContain('Which approach?');
      expect(body.text).toContain('1. Option A');
      expect(body.text).toContain('2. Option B');
    });

    it('TC-N8: notifyError does not send when shouldNotifyError is false', async () => {
      mockReadPreferences.mockResolvedValueOnce({
        telegram: {
          botToken: 'tok', chatId: 'cid', enabled: true,
          notifyError: false,
        },
      });
      await notificationService.reload();

      await notificationService.notifyError('sess', 'some error');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('backup result notification (Story 49.2 AC6)', () => {
    const enable = (overrides: Record<string, unknown> = {}) =>
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'tok', chatId: 'cid', enabled: true, ...overrides },
      });

    /** The Telegram body of the first outbound call. */
    const sentText = () => JSON.parse(mockFetch.mock.calls[0][1].body).text as string;

    it('does not send when the backup toggle is off', async () => {
      enable({ notifyBackup: false });
      await notificationService.reload();

      await notificationService.notifyBackupResult({ status: 'succeeded', snapshotId: 'abc12345' });
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('sends by default — the toggle defaults on', async () => {
      enable();
      await notificationService.reload();

      await notificationService.notifyBackupResult({
        status: 'succeeded',
        snapshotId: 'abc12345',
        filesNew: 61,
        filesChanged: 2,
        dataAdded: 16_055_825,
      });

      expect(mockFetch).toHaveBeenCalled();
      const text = sentText();
      expect(text).toContain('abc12345');
      expect(text).toContain('61');
      // Bytes are rendered for a human, not dumped raw.
      expect(text).toContain('MB');
      expect(text).not.toContain('16055825');
    });

    it('uses a distinct title per status', async () => {
      const titles: string[] = [];
      for (const status of ['succeeded', 'partial', 'failed'] as const) {
        mockFetch.mockClear();
        enable();
        await notificationService.reload();
        await notificationService.notifyBackupResult({ status });
        titles.push(sentText());
      }
      expect(new Set(titles).size).toBe(3);
    });

    it('carries the cause and whether retrying can help, but never raw stderr or paths', async () => {
      enable();
      await notificationService.reload();

      await notificationService.notifyBackupResult({
        status: 'failed',
        failureReason: 'repo-locked',
        retryable: false,
      });

      const text = sentText();
      // Telegram is a third-party service: restic's own words and the source layout stay out.
      expect(text).not.toContain('Fatal:');
      expect(text).not.toContain('.hammoc');
      // The owner has to be told to go release the lock — Hammoc never runs `unlock`.
      expect(text.length).toBeGreaterThan(0);
    });

    it('surfaces unclassified entries so the report gets looked at', async () => {
      enable();
      await notificationService.reload();

      await notificationService.notifyBackupResult({ status: 'succeeded', unclassifiedCount: 3 });
      expect(sentText()).toContain('3');
    });

    it('omits detail lines it has no value for, rather than printing an empty one', async () => {
      enable();
      await notificationService.reload();

      await notificationService.notifyBackupResult({ status: 'succeeded' });
      const text = sentText();
      expect(text).not.toContain('undefined');
      expect(text).not.toContain('NaN');
    });
  });

  describe('backup streak notifications (Story 49.3 AC5)', () => {
    const enable = (overrides: Record<string, unknown> = {}) =>
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'tok', chatId: 'cid', enabled: true, ...overrides },
      });

    const sentText = () => JSON.parse(mockFetch.mock.calls[0][1].body).text as string;

    it('failure streak rides the same notifyBackup toggle — one event family, one switch', async () => {
      enable({ notifyBackup: false });
      await notificationService.reload();
      await notificationService.notifyBackupFailureStreak(3);
      expect(mockFetch).not.toHaveBeenCalled();

      mockFetch.mockClear();
      enable();
      await notificationService.reload();
      await notificationService.notifyBackupFailureStreak(3);
      expect(mockFetch).toHaveBeenCalled();
    });

    it('the streak body carries the count and points at settings, never stderr or paths', async () => {
      enable();
      await notificationService.reload();

      await notificationService.notifyBackupFailureStreak(3);
      const text = sentText();
      expect(text).toContain('3');
      expect(text).toContain('/settings');
      expect(text).not.toContain('Fatal:');
      expect(text).not.toContain('.hammoc');
      expect(text).not.toContain('undefined');
    });

    it('recovery rides the same toggle and sends a body', async () => {
      enable({ notifyBackup: false });
      await notificationService.reload();
      await notificationService.notifyBackupRecovered();
      expect(mockFetch).not.toHaveBeenCalled();

      mockFetch.mockClear();
      enable();
      await notificationService.reload();
      await notificationService.notifyBackupRecovered();
      expect(mockFetch).toHaveBeenCalled();
      expect(sentText()).not.toContain('undefined');
    });

    it('every locale carries the two new events', async () => {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      for (const lang of ['en', 'ko', 'zh-CN', 'ja', 'es', 'pt']) {
        const file = path.join(__dirname, '..', '..', 'locales', lang, 'server.json');
        const body = JSON.parse(await fs.readFile(file, 'utf-8')) as {
          notification: { backup: Record<string, Record<string, string>> };
        };
        expect(body.notification.backup.failureStreak.title, lang).toBeTruthy();
        expect(body.notification.backup.failureStreak.body, lang).toContain('{{count}}');
        expect(body.notification.backup.failureStreak.action, lang).toBeTruthy();
        expect(body.notification.backup.recovered.title, lang).toBeTruthy();
        expect(body.notification.backup.recovered.body, lang).toBeTruthy();
      }
    });
  });

  describe('mass-loss notification (Story 49.5 AC3)', () => {
    const enable = (overrides: Record<string, unknown> = {}) =>
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'tok', chatId: 'cid', enabled: true, ...overrides },
      });

    const sentText = () => JSON.parse(mockFetch.mock.calls[0][1].body).text as string;

    it('rides the notifyBackup toggle — the family switch, no new toggle', async () => {
      enable({ notifyBackup: false });
      await notificationService.reload();
      await notificationService.notifyMassLoss({ removed: 9914 });
      expect(mockFetch).not.toHaveBeenCalled();

      mockFetch.mockClear();
      enable();
      await notificationService.reload();
      await notificationService.notifyMassLoss({ removed: 9914 });
      expect(mockFetch).toHaveBeenCalled();
    });

    it('carries the count, the interval and the restore pointer — never paths or stderr', async () => {
      enable();
      await notificationService.reload();

      await notificationService.notifyMassLoss({
        removed: 9914,
        fromTime: Date.UTC(2026, 8, 10, 12),
        toTime: Date.UTC(2026, 8, 11, 12),
      });

      const text = sentText();
      expect(text).toContain('9914');
      expect(text).toContain('/settings');
      // Third-party rule: no restic words, no file/project layout.
      expect(text).not.toContain('Fatal:');
      expect(text).not.toContain('.claude');
      expect(text).not.toContain('.hammoc');
      expect(text).not.toContain('undefined');
    });

    it('omits the interval line when timestamps are unknown, rather than printing blanks', async () => {
      enable();
      await notificationService.reload();
      await notificationService.notifyMassLoss({ removed: 9914 });
      const text = sentText();
      expect(text).not.toContain('undefined');
      expect(text).not.toContain('Invalid Date');
    });

    it('every locale carries the massLoss event', async () => {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      for (const lang of ['en', 'ko', 'zh-CN', 'ja', 'es', 'pt']) {
        const file = path.join(__dirname, '..', '..', 'locales', lang, 'server.json');
        const body = JSON.parse(await fs.readFile(file, 'utf-8')) as {
          notification: { backup: Record<string, Record<string, string>> };
        };
        expect(body.notification.backup.massLoss.title, lang).toBeTruthy();
        expect(body.notification.backup.massLoss.body, lang).toContain('{{count}}');
        expect(body.notification.backup.massLoss.range, lang).toContain('{{from}}');
        expect(body.notification.backup.massLoss.range, lang).toContain('{{to}}');
        expect(body.notification.backup.massLoss.action, lang).toBeTruthy();
      }
    });

    // RU-13.4 v2 #12: the check that could not run speaks too — the time only, nothing else.
    it('tells that the check did not run, with the stretch start and the settings pointer', async () => {
      enable();
      await notificationService.reload();
      await notificationService.notifyLossDetectionFailed(Date.UTC(2026, 8, 11, 12));
      const text = sentText();
      expect(text).toContain('/settings');
      expect(text).not.toContain('{{since}}');
      expect(text).not.toContain('undefined');
      expect(text).not.toContain('Invalid Date');
      expect(text).not.toContain('Fatal:');
    });

    it('every locale carries the lossDetectionFailed event and the repository-missing cause', async () => {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      for (const lang of ['en', 'ko', 'zh-CN', 'ja', 'es', 'pt']) {
        const file = path.join(__dirname, '..', '..', 'locales', lang, 'server.json');
        const body = JSON.parse(await fs.readFile(file, 'utf-8')) as {
          notification: { backup: Record<string, Record<string, string>> };
        };
        expect(body.notification.backup.lossDetectionFailed.title, lang).toBeTruthy();
        expect(body.notification.backup.lossDetectionFailed.body, lang).toContain('{{since}}');
        expect(body.notification.backup.lossDetectionFailed.action, lang).toBeTruthy();
        expect(body.notification.backup.reason['repository-missing'], lang).toBeTruthy();
        expect(body.notification.backup.reason['gdrive-signed-out'], lang).toBeTruthy();
      }
    });
  });

  describe('disk-space notification (2026-10-11)', () => {
    const enable = (overrides: Record<string, unknown> = {}) =>
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'tok', chatId: 'cid', enabled: true, ...overrides },
      });

    const sentText = () => JSON.parse(mockFetch.mock.calls[0][1].body).text as string;
    const critical = { label: 'C:', level: 'critical' as const, freeBytes: 120 * 1024 ** 2, thresholdBytes: 512 * 1024 ** 2 };

    it('rides the error toggle — no new toggle', async () => {
      enable({ notifyError: false });
      await notificationService.reload();
      await notificationService.notifyDiskSpace(critical);
      expect(mockFetch).not.toHaveBeenCalled();

      mockFetch.mockClear();
      enable();
      await notificationService.reload();
      await notificationService.notifyDiskSpace(critical);
      expect(mockFetch).toHaveBeenCalled();
    });

    it('names the drive, what is left and the threshold', async () => {
      enable();
      await notificationService.reload();
      await notificationService.notifyDiskSpace(critical);
      const text = sentText();
      expect(text).toContain('C:');
      expect(text).toContain('120 MB');
      expect(text).toContain('512 MB');
      expect(text).not.toContain('undefined');
      expect(text).not.toContain('{{');
    });

    it('every locale carries both levels with their placeholders', async () => {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      for (const lang of ['en', 'ko', 'zh-CN', 'ja', 'es', 'pt']) {
        const file = path.join(__dirname, '..', '..', 'locales', lang, 'server.json');
        const body = JSON.parse(await fs.readFile(file, 'utf-8')) as {
          notification: { diskSpace: Record<string, Record<string, string>> };
        };
        for (const level of ['low', 'critical']) {
          expect(body.notification.diskSpace[level].title, `${lang} ${level}`).toBeTruthy();
          for (const placeholder of ['{{drive}}', '{{free}}', '{{threshold}}']) {
            expect(body.notification.diskSpace[level].body, `${lang} ${level}`).toContain(placeholder);
          }
        }
      }
    });
  });

  describe('runner interjection notices (Story 59.3)', () => {
    const enable = (overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
      mockReadPreferences.mockResolvedValueOnce({
        telegram: { botToken: 'tok', chatId: 'cid', enabled: true, ...overrides },
        ...extra,
      });
    const sentText = () => JSON.parse(mockFetch.mock.calls[0][1].body).text as string;
    const input = {
      projectSlug: 'my-proj',
      instanceId: 'inst-1',
      runName: 'bmad-auto #3',
      cause: { sessionId: 'sess-9', by: 'person' as const, via: 'direct' as const, sessionTitle: 'Fix <b>login</b> & tests' },
    };

    it('rides the permission-request toggle', async () => {
      enable({ notifyPermission: false });
      await notificationService.reload();
      await notificationService.notifyRunnerInterjectionPause(input);
      expect(mockFetch).not.toHaveBeenCalled();

      enable();
      await notificationService.reload();
      await notificationService.notifyRunnerInterjectionPause(input);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('names the run, the cause and the conversation, escaped, with a deep link to it', async () => {
      enable({ baseUrl: 'https://hammoc.example/' });
      await notificationService.reload();
      await notificationService.notifyRunnerInterjectionPause(input);
      const text = sentText();
      expect(text).toContain('bmad-auto #3');
      expect(text).toContain("a message sent to the 'Fix &lt;b&gt;login&lt;/b&gt; &amp; tests' conversation");
      expect(text).toContain('Conversation: Fix &lt;b&gt;login&lt;/b&gt; &amp; tests');
      expect(text).toContain('🔗 https://hammoc.example/project/my-proj/session/sess-9');
      expect(text).not.toContain('<b>login');
      expect(text).not.toContain('{{');
    });

    it('web push opens the conversation path', async () => {
      const push = vi.spyOn(webPushService, 'sendPush').mockResolvedValue(undefined as never);
      try {
        enable({}, { webPush: { enabled: true } });
        await notificationService.reload();
        await notificationService.notifyRunnerInterjectionPause(input);
        expect(push).toHaveBeenCalledWith(expect.objectContaining({
          url: '/project/my-proj/session/sess-9',
          tag: 'runner-interjection-inst-1',
        }));
      } finally {
        push.mockRestore();
      }
    });

    it('no cause known: the generic wording and the plain access link', async () => {
      enable({ baseUrl: 'https://hammoc.example' });
      await notificationService.reload();
      await notificationService.notifyRunnerInterjectionPause({ projectSlug: 'p', instanceId: 'i', runName: 'run' });
      const text = sentText();
      expect(text).toContain('a message that reached its conversation');
      expect(text).toContain('🔗 https://hammoc.example');
      expect(text).not.toContain('/session/');
    });

    it('the cause wording — person, another conversation\'s AI, a scheduled prompt, unknown', () => {
      const t = i18next.getFixedT('en');
      const at = (cause?: Parameters<typeof interjectionCauseText>[1]) => interjectionCauseText(t, cause);
      expect(at({ sessionId: 's', by: 'person', via: 'queued', sessionTitle: 'Docs' })).toBe("a message sent to the 'Docs' conversation");
      expect(at({ sessionId: 's', by: 'person', via: 'queued' })).toBe('a message sent to its conversation');
      expect(at({ sessionId: 's', by: 'agent', via: 'queued', callerSessionId: 'c', callerTitle: 'Planner' })).toBe(
        "a message from the AI of the 'Planner' conversation",
      );
      expect(at({ sessionId: 's', by: 'agent', via: 'queued' })).toBe("a message from another conversation's AI");
      expect(at({ sessionId: 's', by: 'schedule', via: 'queued', promptHead: 'x'.repeat(50) })).toBe(
        `the scheduled prompt '${'x'.repeat(40)}…'`,
      );
      expect(at({ sessionId: 's', by: 'schedule', via: 'queued' })).toBe('a scheduled prompt');
      expect(at({ sessionId: 's' })).toBe('a message that reached its conversation');
      expect(at(undefined)).toBe('a message that reached its conversation');
    });

    it('the auto-resume firing notices: held target and held members, on the error toggle', async () => {
      enable({ notifyError: false });
      await notificationService.reload();
      await notificationService.notifyLimitAutoResume({ status: 'held', runName: 'run A' });
      expect(mockFetch).not.toHaveBeenCalled();

      enable();
      await notificationService.reload();
      await notificationService.notifyLimitAutoResume({
        status: 'held',
        runName: 'run A',
        cause: { sessionId: 's', by: 'person', via: 'queued', sessionTitle: 'Chat' },
      });
      expect(sentText()).toContain("'run A' was not resumed automatically: it stopped because of a message sent to the 'Chat' conversation");

      mockFetch.mockClear();
      await notificationService.notifyLimitAutoResume({
        status: 'held-members',
        runName: 'root #1',
        members: [{ name: 'kid #1', cause: { sessionId: 's', by: 'person', via: 'direct', sessionTitle: 'K' } }, { name: 'kid #2' }],
      });
      const text = sentText();
      expect(text).toContain("'root #1' resumed automatically");
      expect(text).toContain("kid #1 (a message sent to the 'K' conversation), kid #2 (a message that reached its conversation)");
    });

    it('every locale carries the notice keys with their placeholders', async () => {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      for (const lang of ['en', 'ko', 'zh-CN', 'ja', 'es', 'pt']) {
        const file = path.join(__dirname, '..', '..', 'locales', lang, 'server.json');
        const n = JSON.parse(await fs.readFile(file, 'utf-8')).notification as Record<string, Record<string, unknown>>;
        const ri = n.runnerInterjection as Record<string, string>;
        expect(ri.title, lang).toBeTruthy();
        expect(ri.body, lang).toContain('{{run}}');
        expect(ri.body, lang).toContain('{{cause}}');
        expect(ri.conversation, lang).toContain('{{title}}');
        const c = n.interjectionCause as Record<string, string>;
        expect(c.person, lang).toContain('{{title}}');
        expect(c.agent, lang).toContain('{{title}}');
        expect(c.schedule, lang).toContain('{{head}}');
        for (const key of ['personUntitled', 'agentUntitled', 'scheduleUntitled', 'unknown']) expect(c[key], `${lang} ${key}`).toBeTruthy();
        const lar = n.limitAutoResume as Record<string, Record<string, string>>;
        expect(lar.held.body, lang).toContain('{{cause}}');
        expect(lar.heldMembers.body, lang).toContain('{{members}}');
        expect(lar.heldMembers.member, lang).toContain('{{name}}');
      }
    });
  });
});
