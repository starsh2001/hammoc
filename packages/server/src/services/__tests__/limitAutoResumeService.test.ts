/**
 * Story 50.3 (Task 6.2): the limit auto-resume trigger — full-fake isolation.
 *
 * Every dep is injected (real preferences file / usage API / ledger / notification
 * NEVER touched — full seam injection keeps this suite off the filesystem entirely),
 * `now` injected, no timers.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SubscriptionRateLimit, PromptScheduleEntry } from '@hammoc/shared';
import {
  LimitAutoResumeService,
  RESET_MARGIN_MS,
  CONTINUE_PROMPT,
  TRANSIENT_RETRY_DELAY_MS,
  TRANSIENT_CONTINUE_PROMPT,
  classifyLimitNotice,
  type LimitAutoResumeServiceDeps,
  type LimitAutoResumeSignal,
} from '../limitAutoResumeService.js';

// Keep the production singleton's lazy deps out of these tests entirely.
vi.mock('../promptScheduleService.js', () => ({ promptScheduleService: {} }));
vi.mock('../rateLimitProbeService.js', async (importOriginal) => {
  // The pure util imports LIMIT_CORROBORATION_THRESHOLD from this module — keep the
  // real constant, fake the service object.
  const actual = await importOriginal<typeof import('../rateLimitProbeService.js')>();
  return { LIMIT_CORROBORATION_THRESHOLD: actual.LIMIT_CORROBORATION_THRESHOLD, rateLimitProbeService: {} };
});
vi.mock('../preferencesService.js', () => ({ preferencesService: {} }));
vi.mock('../notificationService.js', () => ({ notificationService: {} }));
vi.mock('../projectService.js', () => ({ projectService: {} }));
vi.mock('../../handlers/websocket.js', () => ({ getSessionPermissionMode: vi.fn() }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), verbose: vi.fn() }),
}));

const NOW = Date.parse('2026-09-17T00:00:00Z');
const RESET_ISO = '2026-09-17T03:00:00Z';
const RESET = Date.parse(RESET_ISO);

const blockedUsage: SubscriptionRateLimit = {
  fiveHour: { utilization: 0.98, reset: RESET_ISO, status: 'critical' },
} as SubscriptionRateLimit;

function activeEntry(partial: Partial<PromptScheduleEntry>): PromptScheduleEntry {
  return {
    id: 'existing-1',
    prompt: '',
    target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: '/work/proj' },
    recurrence: { kind: 'once', at: RESET },
    nextFireAt: RESET,
    permissionMode: 'default',
    origin: 'limit-auto-resume',
    status: 'active',
    createdAt: NOW,
    timezone: 'UTC',
    ...partial,
  } as PromptScheduleEntry;
}

function makeDeps() {
  return {
    prefs: { read: vi.fn().mockResolvedValue({ limitAutoResumeEnabled: true }) },
    probe: {
      getCachedResult: vi.fn().mockReturnValue(null),
      probe: vi.fn().mockResolvedValue(null),
    },
    schedule: {
      create: vi.fn().mockResolvedValue({ ok: true, entry: activeEntry({ id: 'new-entry' }) }),
      list: vi.fn().mockResolvedValue({ entries: [], maxActiveEntries: 20 }),
    },
    notify: { limitAutoResume: vi.fn().mockResolvedValue(undefined) },
    authority: {
      getLiveMode: vi.fn().mockReturnValue(undefined),
      getEffectivePermissionMode: vi.fn().mockResolvedValue('default'),
    },
    now: () => NOW,
  } satisfies LimitAutoResumeServiceDeps;
}

// Story 55.5: the 'queue' signal kind retired with the queue system — the session
// signal is the base fixture now (the runner kind has its own observer suite).
function sessionSignal(overrides?: Partial<LimitAutoResumeSignal>): LimitAutoResumeSignal {
  return {
    kind: 'session',
    sessionId: 'sess-1',
    provider: 'claude',
    projectSlug: 'proj',
    workingDirectory: '/work/proj',
    noticeText: "You've hit your session limit · resets 5pm (Asia/Seoul)",
    ...overrides,
  };
}

describe('LimitAutoResumeService', () => {
  let deps: ReturnType<typeof makeDeps>;
  let service: LimitAutoResumeService;

  beforeEach(() => {
    deps = makeDeps();
    service = new LimitAutoResumeService(deps);
  });

  describe('toggle gate (AC8) — OFF is completely inert', () => {
    it('absent toggle (fail-closed default) touches NO other service', async () => {
      deps.prefs.read.mockResolvedValue({});
      const result = await service.maybeScheduleAutoResume(sessionSignal());
      expect(result).toEqual({ outcome: 'disabled' });
      expect(deps.probe.getCachedResult).not.toHaveBeenCalled();
      expect(deps.probe.probe).not.toHaveBeenCalled();
      expect(deps.schedule.list).not.toHaveBeenCalled();
      expect(deps.schedule.create).not.toHaveBeenCalled();
      expect(deps.notify.limitAutoResume).not.toHaveBeenCalled();
      expect(service.getLastDecision('session', 'sess-1')).toEqual({ outcome: 'disabled' });
    });

    it('explicit false is OFF too', async () => {
      deps.prefs.read.mockResolvedValue({ limitAutoResumeEnabled: false });
      expect(await service.maybeScheduleAutoResume(sessionSignal())).toEqual({ outcome: 'disabled' });
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });
  });

  describe('Codex is explicitly out of scope (AC10)', () => {
    it('a codex signal returns not-eligible-codex before touching ANYTHING (even prefs)', async () => {
      const result = await service.maybeScheduleAutoResume(sessionSignal({ provider: 'codex' }));
      expect(result).toEqual({ outcome: 'not-eligible-codex' });
      expect(deps.prefs.read).not.toHaveBeenCalled();
      expect(deps.schedule.create).not.toHaveBeenCalled();
      expect(deps.notify.limitAutoResume).not.toHaveBeenCalled();
      expect(service.getLastDecision('session', 'sess-1')).toEqual({ outcome: 'not-eligible-codex' });
    });
  });

  describe('reset-time ladder (AC2/3, SM Decision 1)', () => {
    it('rung 1 — fresh cache resolves: probe() is never called', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      const result = await service.maybeScheduleAutoResume(sessionSignal());
      expect(result.outcome).toBe('scheduled');
      expect(deps.probe.probe).not.toHaveBeenCalled();
      expect(result.fireAt).toBe(RESET + RESET_MARGIN_MS);
    });

    it('rung 2 — stale cache falls to exactly ONE probe(), which resolves', async () => {
      deps.probe.probe.mockResolvedValue(blockedUsage);
      const result = await service.maybeScheduleAutoResume(sessionSignal());
      expect(deps.probe.probe).toHaveBeenCalledTimes(1);
      expect(result.outcome).toBe('scheduled');
      expect(result.fireAt).toBe(RESET + RESET_MARGIN_MS);
    });

    it('rung 3 — probe fails too: the notice phrase is parsed (5pm Asia/Seoul → 08:00Z + margin)', async () => {
      const result = await service.maybeScheduleAutoResume(sessionSignal());
      expect(deps.probe.probe).toHaveBeenCalledTimes(1);
      expect(result.outcome).toBe('scheduled');
      expect(result.fireAt).toBe(Date.parse('2026-09-17T08:00:00Z') + RESET_MARGIN_MS);
    });

    it('all three rungs fail → NO create, a skipped notification, and a recorded decision (AC4)', async () => {
      const result = await service.maybeScheduleAutoResume(
        sessionSignal({ noticeText: 'rate limited, please retry later' }),
      );
      expect(result.outcome).toBe('skipped-unresolved');
      expect(deps.schedule.create).not.toHaveBeenCalled();
      expect(deps.notify.limitAutoResume).toHaveBeenCalledWith({
        status: 'skipped',
        cause: { code: 'unresolved' },
      });
      expect(service.getLastDecision('session', 'sess-1')?.outcome).toBe('skipped-unresolved');
    });
  });

  describe('duplicate prevention (AC9)', () => {
    it('an active auto-resume entry for the same target blocks — judged before the ladder', async () => {
      deps.schedule.list.mockResolvedValue({ entries: [activeEntry({})], maxActiveEntries: 20 });
      const result = await service.maybeScheduleAutoResume(sessionSignal());
      expect(result).toEqual({ outcome: 'already-scheduled', entryId: 'existing-1', fireAt: RESET });
      expect(deps.schedule.create).not.toHaveBeenCalled();
      expect(deps.probe.probe).not.toHaveBeenCalled(); // judged before the ladder
    });

    it('an active auto-resume entry for the same SESSION blocks; a different session does not', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      const sessionEntry = activeEntry({
        id: 'sess-entry',
        target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: '/work/proj' },
      });
      deps.schedule.list.mockResolvedValue({ entries: [sessionEntry], maxActiveEntries: 20 });

      expect((await service.maybeScheduleAutoResume(sessionSignal())).outcome).toBe('already-scheduled');
      expect(deps.schedule.create).not.toHaveBeenCalled();

      const other = await service.maybeScheduleAutoResume(sessionSignal({ sessionId: 'sess-2' }));
      expect(other.outcome).toBe('scheduled');
    });

    it('RU-13.3 v2 #3: two overlapping signals for one target book ONE reservation', async () => {
      // A ledger whose list reflects what create stored — the guard of the second
      // judgment must see the first one's entry.
      const stored: PromptScheduleEntry[] = [];
      deps.schedule.list.mockImplementation(async () => ({ entries: [...stored], maxActiveEntries: 20 }));
      deps.schedule.create.mockImplementation(async () => {
        const entry = activeEntry({ id: `entry-${stored.length + 1}` });
        stored.push(entry);
        return { ok: true, entry };
      });
      // The stale-cache probe is the network round trip both judgments wait on.
      deps.probe.probe.mockImplementation(() => new Promise((r) => setTimeout(() => r(blockedUsage), 5)));

      const [a, b] = await Promise.all([
        service.maybeScheduleAutoResume(sessionSignal()),
        service.maybeScheduleAutoResume(sessionSignal()),
      ]);
      expect(deps.schedule.create).toHaveBeenCalledTimes(1);
      expect([a.outcome, b.outcome].sort()).toEqual(['already-scheduled', 'scheduled']);
    });

    it('RU-13.3 v2 #3: different targets are not serialized behind each other', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      const [a, b] = await Promise.all([
        service.maybeScheduleAutoResume(sessionSignal()),
        service.maybeScheduleAutoResume(sessionSignal({ sessionId: 'sess-2' })),
      ]);
      expect(a.outcome).toBe('scheduled');
      expect(b.outcome).toBe('scheduled');
      expect(deps.schedule.create).toHaveBeenCalledTimes(2);
    });

    it('a user-origin entry for the same target does NOT block (only auto-resume entries count)', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      deps.schedule.list.mockResolvedValue({
        entries: [activeEntry({ origin: 'user' })],
        maxActiveEntries: 20,
      });
      expect((await service.maybeScheduleAutoResume(sessionSignal())).outcome).toBe('scheduled');
    });
  });

  describe('margin + always-future correction (AC7, SM Decision 2)', () => {
    it('future reset → reset + margin', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      const { fireAt } = await service.maybeScheduleAutoResume(sessionSignal());
      expect(fireAt).toBe(RESET + RESET_MARGIN_MS);
    });

    it('a reset already in the past (stale-cache case) → now + margin, so create never sees a past once', async () => {
      const pastUsage = {
        fiveHour: { utilization: 0.98, reset: '2026-09-16T23:00:00Z', status: 'critical' },
      } as SubscriptionRateLimit;
      deps.probe.getCachedResult.mockReturnValue(pastUsage);
      const { fireAt } = await service.maybeScheduleAutoResume(sessionSignal());
      expect(fireAt).toBe(NOW + RESET_MARGIN_MS);
    });
  });

  describe('the create() branch (AC6) — exact argument shapes (queue branch retired in 55.5)', () => {
    it('session branch: session target + CONTINUE_PROMPT; live mode wins the authority ladder', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      deps.authority.getLiveMode.mockReturnValue('plan');
      await service.maybeScheduleAutoResume(sessionSignal());
      const input = deps.schedule.create.mock.calls[0][0];
      expect(input).toEqual({
        prompt: CONTINUE_PROMPT,
        target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: '/work/proj' },
        recurrence: { kind: 'once', at: RESET + RESET_MARGIN_MS },
        authorityMode: 'plan',
        origin: 'limit-auto-resume',
      });
      expect(deps.authority.getEffectivePermissionMode).not.toHaveBeenCalled();
    });

    it('session branch: no live mode → falls to the project effective mode', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      deps.authority.getEffectivePermissionMode.mockResolvedValue('acceptEdits');
      await service.maybeScheduleAutoResume(sessionSignal());
      expect(deps.schedule.create.mock.calls[0][0].authorityMode).toBe('acceptEdits');
    });
  });

  describe('create() refusals are loud (AC4-style exit, no silent drop)', () => {
    it('a cap refusal → skipped notification + recorded decision, outcome skipped-create-refused', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      deps.schedule.create.mockResolvedValue({ ok: false, kind: 'cap', limit: 20, activeCount: 20 });
      const result = await service.maybeScheduleAutoResume(sessionSignal());
      expect(result.outcome).toBe('skipped-create-refused');
      expect(result.reason).toContain('cap');
      expect(deps.notify.limitAutoResume).toHaveBeenCalledWith({
        status: 'skipped',
        cause: { code: 'create-refused', refusal: 'cap' },
      });
      expect(service.getLastDecision('session', 'sess-1')?.outcome).toBe('skipped-create-refused');
    });
  });

  describe('success side effects', () => {
    it('scheduled → scheduled notification with the fire time, decision recorded with entry id', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      const result = await service.maybeScheduleAutoResume(sessionSignal());
      expect(result).toEqual({
        outcome: 'scheduled',
        fireAt: RESET + RESET_MARGIN_MS,
        entryId: 'new-entry',
      });
      expect(deps.notify.limitAutoResume).toHaveBeenCalledWith({
        status: 'scheduled',
        fireAt: RESET + RESET_MARGIN_MS,
      });
      expect(service.getLastDecision('session', 'sess-1')).toEqual(result);
    });

    it('a session signal without sessionId (contract violation) skips without touching the ledger', async () => {
      const result = await service.maybeScheduleAutoResume(sessionSignal({ sessionId: undefined }));
      expect(result.outcome).toBe('skipped-unresolved');
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });
  });

  describe('transient branch (529 Overloaded family)', () => {
    const OVERLOADED_NOTICE =
      'API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.';

    function transientSession(overrides?: Partial<LimitAutoResumeSignal>): LimitAutoResumeSignal {
      return sessionSignal({ errorKind: 'transient', noticeText: OVERLOADED_NOTICE, ...overrides });
    }

    beforeEach(() => {
      // The transient branch rides its OWN consent switch, not limitAutoResumeEnabled.
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true });
    });

    describe('classifyLimitNotice (the CLI-path splitter)', () => {
      it('an "API Error:" framed notice is transient (529 / server throttle / generic status)', () => {
        expect(classifyLimitNotice(OVERLOADED_NOTICE)).toBe('transient');
        expect(classifyLimitNotice('API Error: Server is temporarily limiting requests (not your usage limit) · Rate limited')).toBe('transient');
        expect(classifyLimitNotice('API Error: 500 Internal Server Error')).toBe('transient');
      });

      it('a usage-cap notice (no CLI framing) stays usage-limit', () => {
        expect(classifyLimitNotice("You've hit your session limit · resets 5pm (Asia/Seoul)")).toBe('usage-limit');
      });
    });

    it('books a flat now+5min retry WITHOUT touching the reset ladder, with the transient prompt', async () => {
      const result = await service.maybeScheduleAutoResume(transientSession());
      expect(result.outcome).toBe('scheduled');
      expect(result.fireAt).toBe(NOW + TRANSIENT_RETRY_DELAY_MS);
      expect(deps.probe.getCachedResult).not.toHaveBeenCalled();
      expect(deps.probe.probe).not.toHaveBeenCalled();
      const input = deps.schedule.create.mock.calls[0][0];
      expect(input.prompt).toBe(TRANSIENT_CONTINUE_PROMPT);
      expect(input.recurrence).toEqual({ kind: 'once', at: NOW + TRANSIENT_RETRY_DELAY_MS });
      expect(deps.notify.limitAutoResume).toHaveBeenCalledWith({
        status: 'scheduled',
        fireAt: NOW + TRANSIENT_RETRY_DELAY_MS,
        transient: true,
      });
    });

    it('default (no transientAutoRetryLimit) is UNLIMITED — consecutive deaths keep booking', async () => {
      for (let i = 0; i < 5; i++) {
        expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
      }
      expect(deps.schedule.create).toHaveBeenCalledTimes(5);
    });

    it('0 also means unlimited (the UI stores "empty" as 0)', async () => {
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true, transientAutoRetryLimit: 0 });
      for (let i = 0; i < 3; i++) {
        expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
      }
    });

    it('a cap of N stops the (N+1)th CONSECUTIVE booking with skipped-retry-cap + a loud notice', async () => {
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true, transientAutoRetryLimit: 2 });
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
      const third = await service.maybeScheduleAutoResume(transientSession());
      expect(third.outcome).toBe('skipped-retry-cap');
      expect(deps.schedule.create).toHaveBeenCalledTimes(2);
      expect(deps.notify.limitAutoResume).toHaveBeenLastCalledWith({
        status: 'skipped',
        cause: { code: 'retry-cap', cap: 2 },
      });
      expect(service.getLastDecision('session', 'sess-1')?.outcome).toBe('skipped-retry-cap');
    });

    it('noteTurnSuccess breaks the streak — the cap budget refills after a completed turn', async () => {
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true, transientAutoRetryLimit: 1 });
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('skipped-retry-cap');
      service.noteTurnSuccess('session', 'sess-1');
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
    });

    it('streaks are per target — another session is not throttled by this one', async () => {
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true, transientAutoRetryLimit: 1 });
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('skipped-retry-cap');
      expect((await service.maybeScheduleAutoResume(transientSession({ sessionId: 'sess-2' }))).outcome).toBe('scheduled');
    });

    it('a usage-limit booking does NOT consume transient cap budget', async () => {
      deps.prefs.read.mockResolvedValue({
        limitAutoResumeEnabled: true,
        transientAutoRetryEnabled: true,
        transientAutoRetryLimit: 1,
      });
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      expect((await service.maybeScheduleAutoResume(sessionSignal())).outcome).toBe('scheduled');
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('scheduled');
    });

    it('the transient branch has its OWN fail-closed opt-in (AC8 parity)', async () => {
      deps.prefs.read.mockResolvedValue({});
      expect(await service.maybeScheduleAutoResume(transientSession())).toEqual({ outcome: 'disabled' });
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });

    it('the two consent switches are independent — neither opens the other branch', async () => {
      // Limit auto-resume ON alone must NOT consent to outage retries…
      deps.prefs.read.mockResolvedValue({ limitAutoResumeEnabled: true });
      expect(await service.maybeScheduleAutoResume(transientSession())).toEqual({ outcome: 'disabled' });
      // …and transient retry ON alone must NOT consent to limit auto-resume.
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true });
      expect(await service.maybeScheduleAutoResume(sessionSignal())).toEqual({ outcome: 'disabled' });
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });

    it('the duplicate guard still blocks a second reservation for the same target (AC9 parity)', async () => {
      const sessionEntry = activeEntry({
        id: 'sess-entry',
        target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: '/work/proj' },
      });
      deps.schedule.list.mockResolvedValue({ entries: [sessionEntry], maxActiveEntries: 20 });
      expect((await service.maybeScheduleAutoResume(transientSession())).outcome).toBe('already-scheduled');
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });
  });

  // ── Story 55.4: the runner target axis — per-INSTANCE aggregation ──

  describe('runner target axis (Story 55.4)', () => {
    const runnerSignal = (overrides?: Partial<LimitAutoResumeSignal>): LimitAutoResumeSignal => ({
      kind: 'runner',
      provider: 'claude',
      projectSlug: 'proj',
      workingDirectory: '/work/proj',
      instanceId: 'inst-1',
      noticeText: "You've hit your session limit · resets 5pm (Asia/Seoul)",
      ...overrides,
    });

    it('books a runner-resume reservation with an EMPTY prompt (action, not a prompt)', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      const result = await service.maybeScheduleAutoResume(runnerSignal());
      expect(result.outcome).toBe('scheduled');
      expect(result.fireAt).toBe(RESET + RESET_MARGIN_MS);
      const input = deps.schedule.create.mock.calls[0][0];
      expect(input.prompt).toBe('');
      // The cause rides the target (RU-15.2 v2 #29) — the runner screens read it.
      expect(input.target).toEqual({ kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1', cause: 'usage-limit' });
      expect(input.origin).toBe('limit-auto-resume');
      expect('requestedMode' in input).toBe(false);
      expect(service.getLastDecision('runner', 'inst-1')?.outcome).toBe('scheduled');
    });

    it('opt-in gate OFF is completely inert for runner signals too (fail-closed)', async () => {
      deps.prefs.read.mockResolvedValue({});
      expect(await service.maybeScheduleAutoResume(runnerSignal())).toEqual({ outcome: 'disabled' });
      expect(deps.schedule.list).not.toHaveBeenCalled();
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });

    it('a codex-engine runner failure returns not-eligible-codex before touching anything (AC10 inheritance)', async () => {
      const result = await service.maybeScheduleAutoResume(runnerSignal({ provider: 'codex' }));
      expect(result).toEqual({ outcome: 'not-eligible-codex' });
      expect(deps.prefs.read).not.toHaveBeenCalled();
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });

    it('a runner signal without an instanceId is a contract violation — skipped-unresolved', async () => {
      const result = await service.maybeScheduleAutoResume(runnerSignal({ instanceId: undefined }));
      expect(result.outcome).toBe('skipped-unresolved');
      expect(deps.schedule.create).not.toHaveBeenCalled();
    });

    it('the duplicate guard matches by INSTANCE id, not project (one live reservation per instance)', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      const runnerEntry = activeEntry({
        id: 'runner-entry',
        target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' },
      });
      deps.schedule.list.mockResolvedValue({ entries: [runnerEntry], maxActiveEntries: 20 });
      // Same instance → already-scheduled.
      expect((await service.maybeScheduleAutoResume(runnerSignal())).outcome).toBe('already-scheduled');
      expect(deps.schedule.create).not.toHaveBeenCalled();
      // ANOTHER instance of the SAME project books freely — the premise dismantled.
      expect((await service.maybeScheduleAutoResume(runnerSignal({ instanceId: 'inst-2' }))).outcome).toBe('scheduled');
    });

    it('a session entry of the same project does NOT block a runner booking (axes are separate)', async () => {
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      deps.schedule.list.mockResolvedValue({
        entries: [activeEntry({})],
        maxActiveEntries: 20,
      });
      expect((await service.maybeScheduleAutoResume(runnerSignal())).outcome).toBe('scheduled');
    });

    it('transient retry cap and streak count PER INSTANCE — two instances aggregate independently', async () => {
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true, transientAutoRetryLimit: 1 });
      const transient = (instanceId: string): LimitAutoResumeSignal =>
        runnerSignal({ instanceId, errorKind: 'transient', noticeText: 'API Error: 529 Overloaded' });

      // inst-1 books its one allowed retry, then hits the cap.
      expect((await service.maybeScheduleAutoResume(transient('inst-1'))).outcome).toBe('scheduled');
      expect((await service.maybeScheduleAutoResume(transient('inst-1'))).outcome).toBe('skipped-retry-cap');
      // inst-2's budget is untouched — independent aggregation (the dynamic proof).
      expect((await service.maybeScheduleAutoResume(transient('inst-2'))).outcome).toBe('scheduled');
      // Observed completion of inst-1 resets ITS streak only.
      service.noteTurnSuccess('runner', 'inst-1');
      expect((await service.maybeScheduleAutoResume(transient('inst-1'))).outcome).toBe('scheduled');
      expect((await service.maybeScheduleAutoResume(transient('inst-2'))).outcome).toBe('skipped-retry-cap');
    });

    it('transient runner booking fires at now + TRANSIENT_RETRY_DELAY_MS with the empty prompt', async () => {
      deps.prefs.read.mockResolvedValue({ transientAutoRetryEnabled: true });
      const result = await service.maybeScheduleAutoResume(
        runnerSignal({ errorKind: 'transient', noticeText: 'API Error: 529 Overloaded' }),
      );
      expect(result.outcome).toBe('scheduled');
      expect(result.fireAt).toBe(NOW + TRANSIENT_RETRY_DELAY_MS);
      const input = deps.schedule.create.mock.calls[0][0];
      expect(input.prompt).toBe('');
      // A 529 retry is booked as one, not as a usage-limit reset (RU-15.2 v2 #29).
      expect(input.target).toEqual({ kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1', cause: 'transient' });
    });
  });

  describe('account switch — pending reservations fire now', () => {
    const PULLED_AT = NOW + 60_000;

    it('pulls forward only limit-auto-resume reservations — user and MCP bookings keep their time', async () => {
      const fireNow = vi.fn().mockResolvedValue([]);
      service = new LimitAutoResumeService({ ...deps, schedule: { ...deps.schedule, fireNow } });

      expect(await service.onAccountSwitched()).toBe(0);

      expect(fireNow).toHaveBeenCalledOnce();
      const match = fireNow.mock.calls[0][0] as (e: PromptScheduleEntry) => boolean;
      expect(match(activeEntry({ origin: 'limit-auto-resume' }))).toBe(true);
      expect(match(activeEntry({ origin: 'user' }))).toBe(false);
      expect(match(activeEntry({ origin: 'mcp' }))).toBe(false);
    });

    it('re-records each fired reservation at its new time, so the chat banner stops promising the old one', async () => {
      const fireNow = vi.fn().mockResolvedValue([
        activeEntry({ id: 'new-entry', nextFireAt: PULLED_AT }),
        activeEntry({
          id: 'runner-entry',
          nextFireAt: PULLED_AT,
          target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' },
        }),
      ]);
      service = new LimitAutoResumeService({ ...deps, schedule: { ...deps.schedule, fireNow } });
      deps.probe.getCachedResult.mockReturnValue(blockedUsage);
      await service.maybeScheduleAutoResume(sessionSignal());
      expect(service.getLastDecision('session', 'sess-1')?.fireAt).toBe(RESET + RESET_MARGIN_MS);

      expect(await service.onAccountSwitched()).toBe(2);

      expect(service.getLastDecision('session', 'sess-1')).toEqual({
        outcome: 'scheduled',
        fireAt: PULLED_AT,
        entryId: 'new-entry',
      });
      expect(service.getLastDecision('runner', 'inst-1')).toEqual({
        outcome: 'scheduled',
        fireAt: PULLED_AT,
        entryId: 'runner-entry',
      });
    });
  });
  describe('SR-B v2 #4 — a conversation that got past its failure withdraws its auto-resume', () => {
    it("a later completed turn cancels the conversation's active auto-resume (only that conversation's)", async () => {
      const cancel = vi.fn().mockResolvedValue({ ok: true });
      deps.schedule.list.mockResolvedValue({
        entries: [
          activeEntry({ id: 'mine' }),
          activeEntry({ id: 'other-session', target: { kind: 'session', sessionId: 'sess-2', projectSlug: 'proj', workingDirectory: '/work/proj' } }),
          activeEntry({ id: 'user-booked', origin: 'user' as PromptScheduleEntry['origin'] }),
        ],
        maxActiveEntries: 20,
      });
      service = new LimitAutoResumeService({ ...deps, schedule: { ...deps.schedule, cancel } });
      service.noteTurnSuccess('session', 'sess-1');
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
      expect(cancel).toHaveBeenCalledWith('mine');
    });

    it('a runner success touches no session reservation', async () => {
      const cancel = vi.fn().mockResolvedValue({ ok: true });
      deps.schedule.list.mockResolvedValue({ entries: [activeEntry({ id: 'mine' })], maxActiveEntries: 20 });
      service = new LimitAutoResumeService({ ...deps, schedule: { ...deps.schedule, cancel } });
      service.noteTurnSuccess('runner', 'sess-1');
      await new Promise((r) => setTimeout(r, 20));
      expect(cancel).not.toHaveBeenCalled();
    });

    it('withdrawSessionAutoResume (the engine fallback moved a later message) cancels it and never throws', async () => {
      const cancel = vi.fn().mockRejectedValue(new Error('disk'));
      deps.schedule.list.mockResolvedValue({ entries: [activeEntry({ id: 'mine' })], maxActiveEntries: 20 });
      service = new LimitAutoResumeService({ ...deps, schedule: { ...deps.schedule, cancel } });
      await expect(service.withdrawSessionAutoResume('sess-1', 'moved')).resolves.toBeUndefined();
      expect(cancel).toHaveBeenCalledWith('mine');
    });
  });
});
