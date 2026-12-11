/**
 * RU-13.3 v2 #38 (docs/code-review/RU-13.3.verify24.v2.md 신규-A): a notice a person reads
 * says why in their language. The "did not run" schedule notice (N-15) and the limit
 * auto-resume "not scheduled" notice used to drop the server's English diagnostic — and a
 * runner instance's internal id — into the translated frame.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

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

const PREFS = {
  language: 'ko',
  telegram: { enabled: true, botToken: 'tok', chatId: '42', baseUrl: 'https://public.example.com' },
  webPush: { enabled: true },
};

async function fresh() {
  vi.resetModules();
  const { notificationService } = await import('../notificationService.js');
  const { webPushService } = await import('../webPushService.js');
  return { svc: notificationService, push: vi.mocked(webPushService.sendPush) };
}

const telegramText = (n = 0): string => JSON.parse(mockFetch.mock.calls[n][1].body as string).text as string;

/** What an English diagnostic would leave in a notice: a run of Latin words. */
const ENGLISH_WORDS = /[A-Za-z]{3,}(?: [A-Za-z]{2,}){2,}/;

describe('RU-13.3 v2 #38 — notice reasons in the person\'s language', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadPreferences.mockResolvedValue(PREFS);
    mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
  });

  it('a runner resume that was never restored: a Korean reason, no internal id', async () => {
    const { svc, push } = await fresh();
    await svc.notifyScheduleFailed({
      target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'e3-broken-0001' },
      promptHead: '',
      cause: { code: 'runner-not-restored' },
    });
    const body = push.mock.calls[0][0].body;
    expect(body).toBe(
      '예약이 실행되지 않았습니다: Hammoc 를 다시 시작한 뒤 스크립트 실행이 복원되지 않아 재개하지 못했습니다.',
    );
    expect(telegramText()).not.toContain('never restored');
    // The id rides only the link (which opens that run), never the sentence.
    expect(body).not.toContain('e3-broken-0001');
    expect(push.mock.calls[0][0].url).toBe('/project/proj/runner/e3-broken-0001');
  });

  it('a fire-time permission refusal and a missed grace window', async () => {
    const { svc, push } = await fresh();
    const target = { kind: 'new-session' as const, projectSlug: 'p', workingDirectory: '/w' };
    await svc.notifyScheduleFailed({ target, promptHead: 'nightly report', cause: { code: 'clamp-refused' } });
    await svc.notifyScheduleFailed({ target, promptHead: 'nightly report', cause: { code: 'missed-grace', hours: 2 } });
    const [clamp, grace] = push.mock.calls.map((c) => c[0].body);
    expect(clamp).toBe("'nightly report' 예약이 실행되지 않았습니다: 예약한 뒤 권한이 좁아져서, 예약 당시의 넓은 권한으로는 실행하지 않았습니다.");
    expect(grace).toContain('2시간 넘게 지나 건너뛰었습니다');
    for (const body of [clamp, grace]) expect(body.replace('nightly report', '')).not.toMatch(ENGLISH_WORDS);
  });

  it('an outside error message is quoted after the translated line', async () => {
    const { svc, push } = await fresh();
    await svc.notifyScheduleFailed({
      target: { kind: 'new-session', projectSlug: 'p', workingDirectory: '/w' },
      promptHead: '',
      cause: { code: 'session-spawn-failed', detail: 'engine binary missing' },
    });
    expect(push.mock.calls[0][0].body).toBe('예약이 실행되지 않았습니다: 새 대화를 시작하지 못했습니다(engine binary missing).');
  });

  it('every schedule failure code has a Korean line', async () => {
    const { svc, push } = await fresh();
    const target = { kind: 'new-session' as const, projectSlug: 'p', workingDirectory: '/w' };
    const causes = [
      { code: 'project-unregistered' },
      { code: 'project-retargeted' },
      { code: 'clamp-refused' },
      { code: 'session-gone' },
      { code: 'chain-cap', count: 10 },
      { code: 'chain-content-limit' },
      { code: 'relocating' },
      { code: 'held-interjection-unrecorded', run: '야간 배치' },
      { code: 'session-spawn-failed', detail: 'x' },
      { code: 'runner-not-restored' },
      { code: 'runner-resume-refused', detail: 'x' },
      { code: 'unexpected', detail: 'x' },
      { code: 'missed-grace', hours: 2 },
    ] as const;
    for (const cause of causes) await svc.notifyScheduleFailed({ target, promptHead: '', cause });
    for (const [i, call] of push.mock.calls.entries()) {
      const reason = call[0].body.replace('예약이 실행되지 않았습니다: ', '');
      expect(reason, causes[i].code).not.toMatch(/notification\.|[a-z]+-[a-z]+/);
      expect(reason, causes[i].code).not.toMatch(ENGLISH_WORDS);
    }
  });

  it('limit auto-resume "not scheduled": each branch in Korean', async () => {
    const { svc, push } = await fresh();
    await svc.notifyLimitAutoResume({ status: 'skipped', cause: { code: 'retry-cap', cap: 3 } });
    await svc.notifyLimitAutoResume({ status: 'skipped', cause: { code: 'unresolved' } });
    await svc.notifyLimitAutoResume({ status: 'skipped', cause: { code: 'create-refused', refusal: 'cap' } });
    const prefix = '사용량 한도로 작업이 중단되었지만 자동 재개를 예약하지 못했습니다: ';
    expect(push.mock.calls.map((c) => c[0].body)).toEqual([
      `${prefix}연속 자동 재시도 상한(3회)에 도달했습니다.`,
      `${prefix}한도가 풀리는 시각을 알아내지 못했습니다.`,
      `${prefix}활성 예약이 이미 최대 개수입니다.`,
    ]);
    expect(telegramText(2)).not.toContain('refused by the ledger');
  });
});
