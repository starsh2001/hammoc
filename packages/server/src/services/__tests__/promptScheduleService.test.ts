/**
 * Story 50.1: the prompt-schedule ledger + scheduler.
 *
 * Isolation, non-negotiable (the 49.x discipline): `HAMMOC_HOME_OVERRIDE` keeps the real
 * home untouched; the firing primitives (chain push, session spawn, runner resume)
 * are injected seams — no real chain state, no real engine, no real runner hub; no
 * real timer is ever awaited (`checkOnce()` is called directly, `start()`'s immediate
 * check is observed via polling); `now` is injected.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EngineProvider, PermissionMode, PromptScheduleEntry, RunnerHeldMember } from '@hammoc/shared';
import type { PushChainItemsResult, SpawnSessionTurnResult } from '../../handlers/websocket.js';
import {
  PromptScheduleService,
  MAX_ACTIVE_ENTRIES,
  MISSED_GRACE_MS,
  type PromptScheduleCreateInput,
} from '../promptScheduleService.js';

const schedLog = vi.hoisted(() => ({ info: [] as string[] }));
vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn((m: string) => schedLog.info.push(m)), debug: vi.fn(), verbose: vi.fn() }),
}));
// The production default seams dereference these modules; tests always inject, so the
// heavy module graphs (socket.io, engine pool, project store) are stubbed away entirely.
vi.mock('../../handlers/websocket.js', () => ({
  pushChainItems: vi.fn(),
  spawnSessionTurn: vi.fn(),
  isSessionStreaming: vi.fn(),
  getSessionPermissionMode: vi.fn(),
}));
vi.mock('../sessionService.js', () => ({ sessionService: {} }));
vi.mock('../projectService.js', () => ({ projectService: {} }));
// Story 55.4: the runner-resume exit's production defaults (hub + registry) are
// stubbed away like the other heavy graphs; tests always inject the runner seam.
vi.mock('../scriptRunnerHubService.js', () => ({ scriptRunnerHub: {} }));
vi.mock('../scriptRunner/scriptRunnerRegistry.js', () => ({ sharedScriptRunnerRegistry: {} }));

const BASE = 1_800_000_000_000;

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('promptScheduleService', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;

  let pushCalls: Array<{ sessionId: string; prompts: string[]; opts: Record<string, unknown> }>;
  let pushResult: PushChainItemsResult;
  let spawnCalls: Array<Record<string, unknown>>;
  let spawnResult: SpawnSessionTurnResult;
  // Story 55.4: runner-resume exit seam state.
  let runnerStates: Map<string, string>;
  let runnerStateCalls: Array<{ projectSlug: string; instanceId: string }>;
  let runnerResumeCalls: Array<{ projectSlug: string; instanceId: string }>;
  let runnerResumeImpl: () => Promise<unknown>;
  // Story 59.1: interjection holds and pause episodes per instance.
  let runnerHeld: Set<string>;
  let runnerEpisodes: Map<string, number>;
  let reservationsChanged: string[];
  // Story 59.3: the firing's "skipped" notices and the held target's description.
  let notices: unknown[];
  let heldDescriptions: Map<string, RunnerHeldMember>;
  let streaming: boolean;
  let sessionExistsFlag: boolean;
  let liveMode: PermissionMode | undefined;
  let resolveCalls: string[];
  let resolveImpl: (slug: string) => Promise<{ originalPath: string } | null>;
  let effectiveMode: PermissionMode;
  let providerCalls: number;
  let provider: EngineProvider;
  let codexDefaults: {
    model?: string;
    effort?: string;
    serviceTier?: string;
    approvalPolicy: 'untrusted';
    sandboxPolicy: 'workspace-write';
  };

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;

    pushCalls = [];
    pushResult = { ok: true, chainLength: 1 };
    spawnCalls = [];
    spawnResult = { ok: true, sessionId: 'spawned-1' };
    runnerStates = new Map();
    runnerStateCalls = [];
    runnerResumeCalls = [];
    runnerResumeImpl = async () => undefined;
    runnerHeld = new Set();
    runnerEpisodes = new Map();
    schedLog.info.length = 0;
    reservationsChanged = [];
    notices = [];
    heldDescriptions = new Map();
    streaming = false;
    sessionExistsFlag = true;
    liveMode = undefined;
    resolveCalls = [];
    resolveImpl = async () => ({ originalPath: 'D:/work' });
    effectiveMode = 'auto';
    providerCalls = 0;
    provider = 'claude';
    codexDefaults = { approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' };

    service = new PromptScheduleService({
      chain: {
        push: (sessionId, prompts, opts) => {
          pushCalls.push({ sessionId, prompts: [...prompts], opts: { ...opts } });
          return pushResult;
        },
      },
      spawn: {
        run: async (opts) => {
          spawnCalls.push({ ...opts });
          return spawnResult;
        },
      },
      runner: {
        instanceState: (projectSlug, instanceId) => {
          runnerStateCalls.push({ projectSlug, instanceId });
          return runnerStates.get(instanceId);
        },
        resume: (projectSlug, instanceId) => {
          runnerResumeCalls.push({ projectSlug, instanceId });
          return runnerResumeImpl();
        },
        reservationsChanged: (projectSlug) => reservationsChanged.push(projectSlug),
        interjectionHeld: (_projectSlug, instanceId) => runnerHeld.has(instanceId),
        instanceEpisode: (_projectSlug, instanceId) => runnerEpisodes.get(instanceId),
        describeHeld: async (_projectSlug, instanceId) => heldDescriptions.get(instanceId),
      },
      notify: {
        limitAutoResume: async (input) => {
          notices.push(input);
        },
      },
      session: {
        isStreaming: () => streaming,
        exists: async () => sessionExistsFlag,
        getLiveMode: () => liveMode,
      },
      project: {
        resolve: (slug) => {
          resolveCalls.push(slug);
          return resolveImpl(slug);
        },
        getEffectivePermissionMode: async () => effectiveMode,
        getEffectiveProvider: async () => {
          providerCalls += 1;
          return provider;
        },
        getEffectiveCodexDefaults: async () => codexDefaults,
      },
      now: () => now,
    });
  });

  afterEach(async () => {
    service.resetForTests();
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(home, { recursive: true, force: true });
  });

  const baseInput = (over: Partial<PromptScheduleCreateInput> = {}): PromptScheduleCreateInput => ({
    prompt: 'do the thing',
    target: { kind: 'session', sessionId: 'sess-1', projectSlug: 'proj', workingDirectory: 'D:/work' },
    recurrence: { kind: 'once', at: now + 60_000 },
    authorityMode: 'auto',
    origin: 'user',
    ...over,
  });

  const createEntry = async (over: Partial<PromptScheduleCreateInput> = {}): Promise<PromptScheduleEntry> => {
    const result = await service.create(baseInput(over));
    if (!result.ok) throw new Error(`create refused: ${JSON.stringify(result)}`);
    return result.entry;
  };

  const readEntries = async (): Promise<PromptScheduleEntry[]> => {
    const raw = await fs.readFile(ledgerPath(), 'utf-8');
    return (JSON.parse(raw) as { entries: PromptScheduleEntry[] }).entries;
  };

  // ── ledger (AC1 / AC6-front / AC9 — test plan 5.2) ──

  describe('ledger', () => {
    it('persists an entry and a fresh service instance reads it back (reload survival)', async () => {
      const entry = await createEntry();
      expect(entry.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);

      const rebooted = new PromptScheduleService({ now: () => now });
      const summary = await rebooted.list();
      expect(summary.entries.map((e) => e.id)).toEqual([entry.id]);
      expect(summary.maxActiveEntries).toBe(MAX_ACTIVE_ENTRIES);
    });

    it('stores the CLAMPED mode, not the requested one (creation clamp, AC6 first half)', async () => {
      const entry = await createEntry({ authorityMode: 'auto', requestedMode: 'default' });
      expect(entry.permissionMode).toBe('default');
    });

    it('refuses creation when the requested mode is broader than the authority', async () => {
      const result = await service.create(
        baseInput({ authorityMode: 'default', requestedMode: 'bypassPermissions' }),
      );
      expect(result).toMatchObject({ ok: false, kind: 'clamp-rejected' });
      await expect(fs.access(ledgerPath())).rejects.toThrow(); // nothing was written
    });

    // RU-13.3 v2 verify28 신규-A: the refusal carries the clamp's branch code next to the
    // English sentence, so the human dialog can translate it.
    it.each([
      ['default', 'bypassPermissions', 'broader'],
      ['plan', 'default', 'plan-held'],
      ['dontAsk', 'acceptEdits', 'dont-ask'],
    ] as const)('a %s authority refusing %s carries code %s', async (authorityMode, requestedMode, code) => {
      const result = await service.create(baseInput({ authorityMode, requestedMode }));
      expect(result).toMatchObject({ ok: false, kind: 'clamp-rejected', code });
      if (!result.ok && result.kind === 'clamp-rejected') {
        expect(result.reason).toMatch(/^permission escalation blocked: /);
      }
    });

    it('refuses a once reservation whose fire time is already past (SM Decision 4)', async () => {
      const result = await service.create(
        baseInput({ recurrence: { kind: 'once', at: now - 1 } }),
      );
      expect(result).toEqual({ ok: false, kind: 'past-fire-time' });
    });

    it('refuses out-of-domain recurrence fields at the door (VAL-001 — firing-runaway guard)', async () => {
      // interval.hours ≤ 0 is THE dangerous one: if it were admitted, every advance
      // would land at/before now and the entry would fire each 60s tick.
      const runaway = await service.create(
        baseInput({ recurrence: { kind: 'interval', hours: 0 } }),
      );
      expect(runaway).toMatchObject({ ok: false, kind: 'invalid-recurrence' });

      const rollover = await service.create(
        baseInput({ recurrence: { kind: 'daily', hour: 24, minute: 0 } }),
      );
      expect(rollover).toMatchObject({ ok: false, kind: 'invalid-recurrence' });

      await expect(fs.access(ledgerPath())).rejects.toThrow(); // nothing was written
    });

    it(`fails LOUDLY (discriminated) past ${MAX_ACTIVE_ENTRIES} active entries (AC9)`, async () => {
      for (let i = 0; i < MAX_ACTIVE_ENTRIES; i++) {
        await createEntry({ recurrence: { kind: 'once', at: now + 60_000 + i } });
      }
      const overflow = await service.create(baseInput());
      expect(overflow).toEqual({
        ok: false,
        kind: 'cap',
        limit: MAX_ACTIVE_ENTRIES,
        activeCount: MAX_ACTIVE_ENTRIES,
      });
    });

    it('cancel transitions active → cancelled exactly once', async () => {
      const entry = await createEntry();
      expect(await service.cancel(entry.id)).toEqual({ ok: true });
      expect((await service.list()).entries).toHaveLength(0); // list is active-only
      expect(await service.cancel(entry.id)).toEqual({ ok: false, kind: 'not-active' });
      expect(await service.cancel('no-such-id')).toEqual({ ok: false, kind: 'not-found' });
    });

    it('allows an empty prompt (runner-resume is an action, not a prompt)', async () => {
      const entry = await createEntry({
        prompt: '',
        target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-empty' },
      });
      expect(entry.prompt).toBe('');
    });

    // Story 50.2 Task 2 — createdBySessionId is a RECORDING field (ownership evidence for
    // the MCP cancel tool), not schedule logic: pass-through when given, absent when omitted.
    it('records createdBySessionId verbatim when the input carries it (50.2 ownership evidence)', async () => {
      const entry = await createEntry({ origin: 'mcp', createdBySessionId: 'creator-sess-9' });
      expect(entry.createdBySessionId).toBe('creator-sess-9');
      const persisted = await readEntries();
      expect(persisted[0].createdBySessionId).toBe('creator-sess-9');
    });

    it('leaves createdBySessionId absent when the input omits it (existing entrances unaffected)', async () => {
      const entry = await createEntry();
      expect(entry.createdBySessionId).toBeUndefined();
      const persisted = await readEntries();
      expect('createdBySessionId' in persisted[0]).toBe(false);
    });

    it('a corrupt ledger makes the tick harmless: no throw, no overwrite, no firing', async () => {
      await fs.mkdir(path.dirname(ledgerPath()), { recursive: true });
      await fs.writeFile(ledgerPath(), 'not json {{{', 'utf-8');

      await service.checkOnce();

      expect(await fs.readFile(ledgerPath(), 'utf-8')).toBe('not json {{{'); // never written over
      expect(pushCalls).toHaveLength(0);
      expect(resolveCalls).toHaveLength(0);
    });
  });

  // ── scheduler judgment (AC3 / AC7 — test plan 5.3) ──

  describe('dueness judgment', () => {
    it('does not fire before the fire time', async () => {
      await createEntry();
      await service.checkOnce();
      expect(pushCalls).toHaveLength(0);
    });

    it('fires exactly once after the fire time, then the once entry is completed', async () => {
      const entry = await createEntry();
      now += 60_000;
      await service.checkOnce();
      expect(pushCalls).toHaveLength(1);

      await service.checkOnce(); // second sweep — nothing left
      expect(pushCalls).toHaveLength(1);
      const [stored] = await readEntries();
      expect(stored.id).toBe(entry.id);
      expect(stored.status).toBe('completed');
      expect(stored.lastFiredAt).toBe(now);
    });

    it('still fires exactly AT the grace boundary (missed-but-recoverable, AC7)', async () => {
      await createEntry();
      now += 60_000 + MISSED_GRACE_MS; // missedBy === grace, not beyond
      await service.checkOnce();
      expect(pushCalls).toHaveLength(1);
    });

    it('past the grace window a once entry expires unfired, with a record', async () => {
      await createEntry();
      now += 60_000 + MISSED_GRACE_MS + 1;
      await service.checkOnce();
      expect(pushCalls).toHaveLength(0);
      const [stored] = await readEntries();
      expect(stored.status).toBe('expired');
      expect(stored.lastError).toContain('grace');
    });

    it('past the grace window a recurring entry only advances — no catch-up burst', async () => {
      await createEntry({ recurrence: { kind: 'interval', hours: 1 } });
      now += 3_600_000 + MISSED_GRACE_MS + 1;
      await service.checkOnce();
      expect(pushCalls).toHaveLength(0);
      const [stored] = await readEntries();
      expect(stored.status).toBe('active');
      expect(stored.nextFireAt).toBe(now + 3_600_000); // strictly future — one skip, no backlog
    });

    it('start() performs the boot catch-up check immediately', async () => {
      await createEntry();
      now += 60_000;
      service.start();
      await waitFor(() => pushCalls.length === 1);
      service.stop();
    });

    it('duplicate start() does not stack a second timer', async () => {
      service.start();
      const timer = (service as unknown as { timer: unknown }).timer;
      service.start();
      expect((service as unknown as { timer: unknown }).timer).toBe(timer);
      service.stop();
    });

    it('a tick with zero active entries costs one ledger read and nothing else (AC3)', async () => {
      await service.checkOnce(); // no file at all
      const entry = await createEntry(); // one active, but not due
      await service.checkOnce();
      expect(resolveCalls).toHaveLength(0);
      expect(pushCalls).toHaveLength(0);
      expect(spawnCalls).toHaveLength(0);
      expect((await readEntries())[0].id).toBe(entry.id); // and the ledger is untouched
    });
  });

  describe('fireNow — pull matching reservations forward', () => {
    it('fires only the matching entries, through the ordinary exit, and leaves the rest on their time', async () => {
      const later = { kind: 'once' as const, at: now + 3 * 3_600_000 };
      const auto = await createEntry({ origin: 'limit-auto-resume', recurrence: later });
      const user = await createEntry({
        target: { kind: 'session', sessionId: 'sess-2', projectSlug: 'proj', workingDirectory: 'D:/work' },
        recurrence: later,
      });

      const pulled = await service.fireNow((e) => e.origin === 'limit-auto-resume');

      expect(pulled.map((e) => [e.id, e.nextFireAt])).toEqual([[auto.id, now]]);
      expect(pushCalls).toEqual([
        // Story 59.4 (detail 4): a person's usage-limit auto-resume is a continuation.
        // Story 64.2: still a scheduled turn — no person behind its tool calls.
        // RU-01.2.1 v2 #53: the person turned auto-resume on to go on without them, so the
        // continuation runs through a chain its failure stopped (resumesHalt).
        { sessionId: 'sess-1', prompts: ['do the thing'], opts: { workingDirectory: 'D:/work', permissionMode: 'auto', personOrigin: true, resumesHalt: true, scheduled: true } },
      ]);
      const stored = await readEntries();
      expect(stored.find((e) => e.id === auto.id)?.status).toBe('completed');
      expect(stored.find((e) => e.id === user.id)).toMatchObject({ status: 'active', nextFireAt: later.at });
    });

    it('with nothing to pull, writes nothing and fires nothing', async () => {
      await createEntry();
      const before = await fs.readFile(ledgerPath(), 'utf-8');

      expect(await service.fireNow(() => false)).toEqual([]);

      expect(pushCalls).toHaveLength(0);
      expect(await fs.readFile(ledgerPath(), 'utf-8')).toBe(before);
    });
  });

  // ── firing (AC4 / AC5 / AC6-back / AC8 — test plan 5.4 / 5.5) ──

  describe('firing', () => {
    it('session exit: ONE synchronous chain push with exact args — no lang, no bypassCap, nothing else (AC5)', async () => {
      await createEntry();
      now += 60_000;
      await service.checkOnce();

      expect(pushCalls).toHaveLength(1);
      expect(pushCalls[0].sessionId).toBe('sess-1');
      expect(pushCalls[0].prompts).toEqual(['do the thing']);
      // Exact-equality on opts proves the ABSENCE of `lang` and `bypassCap` keys.
      // Story 59.4 (AC7): the firing always carries its schedule source.
      expect(pushCalls[0].opts).toEqual({
        workingDirectory: 'D:/work',
        permissionMode: 'auto',
        interjectionSource: { by: 'schedule', via: 'queued', promptHead: 'do the thing' },
        // Story 64.2: the turn is marked as the schedule's (no confirmation card from it).
        scheduled: true,
        // RU-13.3 v2 #24: its notices name the firing.
        scheduleNotice: { promptHead: 'do the thing', fireAt: BASE + 60_000 },
      });
      // The scheduler adds nothing after the push: no spawn, no drain of
      // its own — ordering stays the chain primitive's inherited property.
      expect(spawnCalls).toHaveLength(0);
    });

    it('fire-time clamp blocks a firing booked before the session narrowed — live-mode axis (AC6)', async () => {
      await createEntry({ authorityMode: 'auto' }); // booked from an Auto session
      liveMode = 'default'; // …which has since narrowed to Ask (active stream)
      now += 60_000;
      await service.checkOnce();

      expect(pushCalls).toHaveLength(0);
      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('clamp');
    });

    it('fire-time clamp blocks on the idle ladder too (project effective mode)', async () => {
      await createEntry({ authorityMode: 'auto' });
      liveMode = undefined; // idle session → authority falls to the project effective mode
      effectiveMode = 'default';
      now += 60_000;
      await service.checkOnce();

      expect(pushCalls).toHaveLength(0);
      expect((await readEntries())[0].status).toBe('failed');
    });

    it('a vanished target session is recorded as failure, never swallowed (AC8)', async () => {
      await createEntry();
      sessionExistsFlag = false;
      now += 60_000;
      await service.checkOnce();

      expect(pushCalls).toHaveLength(0);
      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('no longer exists');
    });

    it('an unregistered project is recorded as failure (AC8)', async () => {
      await createEntry();
      resolveImpl = async () => null;
      now += 60_000;
      await service.checkOnce();

      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('no longer registered');
    });

    it('a chain-cap refusal is recorded as failure (existing limit passes through, AC8)', async () => {
      await createEntry();
      pushResult = { ok: false, kind: 'cap', currentCount: 10 };
      now += 60_000;
      await service.checkOnce();

      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('cap');
    });

    it('new-session exit: spawn with exact args, provider resolved via the existing effective chain', async () => {
      await createEntry({
        target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: 'D:/work' },
      });
      now += 60_000;
      await service.checkOnce();

      expect(providerCalls).toBe(1); // 44.2 resolution reused, not re-invented
      expect(spawnCalls).toHaveLength(1);
      // Exact-equality proves no lang, no model/effort invention, no codexDefaults on claude.
      expect(spawnCalls[0]).toEqual({
        prompt: 'do the thing',
        workingDirectory: 'D:/work',
        projectSlug: 'proj',
        permissionMode: 'auto',
        provider: 'claude',
        scheduled: true,
        scheduleNotice: { promptHead: 'do the thing', fireAt: BASE + 60_000 },
      });
      expect((await readEntries())[0].status).toBe('completed');
    });

    it('new-session exit on a codex project carries the resolved codex defaults (44.3 reuse)', async () => {
      provider = 'codex';
      // BS-31: the whole bundle rides — a resolved service tier included. Auto × workspace-write
      // reads as Auto, the booking's mode (RU-13.3 v2 #41 — the clamp reads the Codex defaults).
      codexDefaults = { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write', serviceTier: 'priority' };
      await createEntry({
        target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: 'D:/work' },
      });
      now += 60_000;
      await service.checkOnce();

      expect(spawnCalls[0].codexDefaults).toEqual(codexDefaults);
      expect(spawnCalls[0].codexDefaults?.serviceTier).toBe('priority');
      // A person's booking carries no cap — the project's defaults rule.
      expect(spawnCalls[0]).not.toHaveProperty('codexPolicyCap');
    });

    it("a tool-booked reservation keeps its creator's Codex cap — narrowed by a requested mode — for a Codex firing", async () => {
      provider = 'codex';
      codexDefaults = { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' }; // admits both bookings (RU-13.3 v2 #41)
      const cap = { approvalPolicy: 'never' as const, sandboxPolicy: 'danger-full-access' as const };
      await createEntry({
        target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: 'D:/work' },
        codexPolicyCap: cap,
      });
      // requestedMode narrows the cap like it narrows the Claude mode
      await createEntry({
        target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: 'D:/work' },
        authorityMode: 'bypassPermissions',
        requestedMode: 'acceptEdits',
        codexPolicyCap: cap,
      });
      const entries = await readEntries();
      expect(entries[0].codexPolicyCap).toEqual(cap);
      expect(entries[1].codexPolicyCap).toEqual({ approvalPolicy: 'untrusted', sandboxPolicy: 'workspace-write' });
      now += 60_000;
      await service.checkOnce();
      expect(spawnCalls.map((c) => c.codexPolicyCap)).toEqual([cap, entries[1].codexPolicyCap]);
    });

    it('a tool-booked chain firing hands its Codex cap to the chained item', async () => {
      const cap = { approvalPolicy: 'untrusted' as const, sandboxPolicy: 'read-only' as const };
      await createEntry({ codexPolicyCap: cap });
      now += 60_000;
      await service.checkOnce();
      expect(pushCalls[0].opts).toMatchObject({ codexPolicyCap: cap });
    });

    it('a spawn failure is recorded as failure with the engine message (AC8)', async () => {
      await createEntry({
        target: { kind: 'new-session', projectSlug: 'proj', workingDirectory: 'D:/work' },
      });
      spawnResult = { ok: false, kind: 'engine-error', message: 'engine went sideways' };
      now += 60_000;
      await service.checkOnce();

      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('engine went sideways');
    });

    // ── Story 55.4: runner-resume exit — the (retired) queue-resume idiom re-targeted to ONE instance ──

    it("lists a project's live runner-resume reservations and tells the runner screens when they move", async () => {
      runnerStates.set('inst-1', 'error-paused');
      const entry = await createEntry({
        prompt: '',
        target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1', episode: 42, cause: 'transient' },
      });
      await createEntry({ prompt: 'not a runner entry' });
      expect(reservationsChanged).toEqual(['proj']);
      expect(await service.activeRunnerResumes('proj')).toEqual([
        // The cause travels to the runner screens (RU-15.2 v2 #29).
        { id: entry.id, instanceId: 'inst-1', fireAt: entry.nextFireAt, episode: 42, cause: 'transient' },
      ]);
      expect(await service.activeRunnerResumes('other')).toEqual([]);
      await service.cancel(entry.id);
      expect(reservationsChanged).toEqual(['proj', 'proj']);
      expect(await service.activeRunnerResumes('proj')).toEqual([]);
    });

    it('a fired runner-resume reservation is announced too', async () => {
      runnerStates.set('inst-1', 'error-paused');
      await createEntry({ prompt: '', target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' } });
      reservationsChanged = [];
      now += 60_000;
      await service.checkOnce();
      expect(reservationsChanged).toEqual(['proj']);
    });

    it('runner exit: existence + resumable-state pre-check, then hub resume acceptance = success', async () => {
      runnerStates.set('inst-1', 'error-paused');
      await createEntry({
        prompt: '',
        target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' },
      });
      now += 60_000;
      await service.checkOnce();

      expect(runnerStateCalls).toEqual([{ projectSlug: 'proj', instanceId: 'inst-1' }]);
      expect(runnerResumeCalls).toEqual([{ projectSlug: 'proj', instanceId: 'inst-1' }]);
      expect((await readEntries())[0].status).toBe('completed');
    });

    it('runner exit refuses when the instance is no longer listed (its tree was deleted)', async () => {
      await createEntry({
        prompt: '',
        target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-gone' },
      });
      now += 60_000;
      await service.checkOnce();

      expect(runnerResumeCalls).toHaveLength(0);
      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      // SR-B v2 #20: told apart from a run that was never restored.
      expect(stored.lastError).toContain('was deleted');
    });

    it('runner exit refuses a non-resumable state (already manually resumed) — an accurate observation, not an error', async () => {
      runnerStates.set('inst-1', 'running');
      await createEntry({
        prompt: '',
        target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' },
      });
      now += 60_000;
      await service.checkOnce();

      expect(runnerResumeCalls).toHaveLength(0);
      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('not resumable');
      expect(stored.lastError).toContain('running');
    });

    it('runner exit records the hub resume rejection (the one-tick-race immediate refusal) as the failure reason', async () => {
      runnerStates.set('inst-1', 'paused');
      runnerResumeImpl = async () => {
        throw new Error('isolation unavailable');
      };
      await createEntry({
        prompt: '',
        target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' },
      });
      now += 60_000;
      await service.checkOnce();

      const [stored] = await readEntries();
      expect(stored.status).toBe('failed');
      expect(stored.lastError).toContain('runner resume refused');
      expect(stored.lastError).toContain('isolation unavailable');
    });

    // ── Story 59.1 (AC7): a run a message stopped waits for a person ──

    it('runner exit checks state, then episode, then the interjection hold — a held target is refused', async () => {
      const fire = async (instanceId: string, episode?: number) => {
        await createEntry({
          prompt: '',
          target: { kind: 'runner-resume', projectSlug: 'proj', instanceId, ...(episode !== undefined ? { episode } : {}) },
        });
        now += 60_000;
        await service.checkOnce();
        return (await readEntries()).find((e) => e.target.kind === 'runner-resume' && e.target.instanceId === instanceId)!;
      };
      runnerHeld = new Set(['inst-running', 'inst-moved', 'inst-held']);
      runnerStates.set('inst-running', 'running');
      expect((await fire('inst-running')).lastError).toContain('not resumable');
      runnerStates.set('inst-moved', 'paused');
      runnerEpisodes.set('inst-moved', 2);
      expect((await fire('inst-moved', 1)).lastError).toContain('left the pause episode');
      runnerStates.set('inst-held', 'error-paused');
      const held = await fire('inst-held');
      expect(held.status).toBe('failed');
      expect(held.lastError).toContain('stopped by a message sent into its conversation');
      expect(runnerResumeCalls).toHaveLength(0);
    });

    it('runner exit resumes a target whose held members stay stopped — they are named in the firing log', async () => {
      runnerStates.set('inst-1', 'paused');
      runnerResumeImpl = async () => ({ row: {}, skippedHeld: [{ instanceId: 'kid-1', displayName: 'kid #1' }] });
      await createEntry({ prompt: '', target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' } });
      now += 60_000;
      await service.checkOnce();
      expect(runnerResumeCalls).toEqual([{ projectSlug: 'proj', instanceId: 'inst-1' }]);
      expect((await readEntries())[0].status).toBe('completed');
      expect(schedLog.info.some((m) => m.includes('interjection-held') && m.includes('kid #1 (kid-1)'))).toBe(true);
    });

    // ── Story 59.3 (AC10): the firing's "skipped" notices ──

    it('a held target: one "skipped" notice with the run name and its cause; other refusals send none', async () => {
      const fire = async (instanceId: string, episode?: number) => {
        await createEntry({
          prompt: '',
          target: { kind: 'runner-resume', projectSlug: 'proj', instanceId, ...(episode !== undefined ? { episode } : {}) },
        });
        now += 60_000;
        await service.checkOnce();
      };
      runnerStates.set('inst-gone-state', 'running');
      await fire('inst-gone-state');
      runnerStates.set('inst-moved', 'paused');
      runnerEpisodes.set('inst-moved', 2);
      await fire('inst-moved', 1);
      runnerStates.set('inst-refused', 'paused');
      runnerResumeImpl = async () => {
        throw new Error('isolation unavailable');
      };
      await fire('inst-refused');
      expect(notices).toEqual([]);

      const cause = { sessionId: 'sess-7', by: 'person', via: 'queued', sessionTitle: 'Chat' } as const;
      runnerHeld.add('inst-held');
      runnerStates.set('inst-held', 'paused');
      heldDescriptions.set('inst-held', { instanceId: 'inst-held', displayName: 'bmad-auto #2', interjection: cause });
      await fire('inst-held');
      await waitFor(() => notices.length === 1);
      expect(notices).toEqual([{ status: 'held', runName: 'bmad-auto #2', cause }]);
    });

    it('a resume that left held members stopped: one notice naming the resumed run and each member with its cause', async () => {
      runnerStates.set('inst-1', 'paused');
      const cause = { sessionId: 'sess-k', by: 'person', via: 'direct', sessionTitle: 'Kid chat' };
      runnerResumeImpl = async () => ({
        row: { displayName: 'root #1' },
        skippedHeld: [
          { instanceId: 'kid-1', displayName: 'kid #1', interjection: cause },
          { instanceId: 'kid-2', displayName: 'kid #2' },
        ],
      });
      await createEntry({ prompt: '', target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' } });
      now += 60_000;
      await service.checkOnce();
      await waitFor(() => notices.length === 1);
      expect(notices).toEqual([{
        status: 'held-members',
        runName: 'root #1',
        members: [{ name: 'kid #1', cause }, { name: 'kid #2' }],
      }]);
    });

    it('no notice: a resume with no held member, a session reservation', async () => {
      runnerStates.set('inst-1', 'paused');
      runnerResumeImpl = async () => ({ row: { displayName: 'root #1' }, skippedHeld: [] });
      await createEntry({ prompt: '', target: { kind: 'runner-resume', projectSlug: 'proj', instanceId: 'inst-1' } });
      await createEntry();
      now += 60_000;
      await service.checkOnce();
      await new Promise((r) => setTimeout(r, 20));
      expect(runnerResumeCalls).toHaveLength(1);
      expect(notices).toEqual([]);
    });

    // ── Story 55.5 (Task 6.2): defined disposal of residual persisted queue-resume entries ──
    it('drops residual queue-resume entries at ledger read (55.5 disposal — no crash, no fire attempt)', async () => {
      const healthy = await createEntry();
      // Simulate a pre-55.5 ledger by writing a residual queue-resume entry alongside.
      const file = JSON.parse(await fs.readFile(ledgerPath(), 'utf-8'));
      file.entries.push({
        id: 'legacy-queue-resume-1',
        prompt: '',
        target: { kind: 'queue-resume', projectSlug: 'proj' },
        recurrence: { kind: 'once', at: now + 30_000 },
        nextFireAt: now + 30_000,
        permissionMode: 'auto',
        origin: 'limit-auto-resume',
        status: 'active',
        createdAt: now,
        timezone: 'UTC',
      });
      await fs.writeFile(ledgerPath(), JSON.stringify(file, null, 2), 'utf-8');

      // The residual entry is invisible to every reader…
      const listed = await service.list();
      expect(listed.entries.map((e) => e.id)).toEqual([healthy.id]);

      // …and a tick past its fire time neither crashes nor attempts any exit for it.
      now += 60_000;
      await service.checkOnce();
      const entries = await readEntries();
      expect(entries.some((e) => e.id === 'legacy-queue-resume-1')).toBe(false);
    });

    it('one entry throwing does not kill its siblings in the same tick (AC 4.6)', async () => {
      const failing = await createEntry({
        target: { kind: 'session', sessionId: 'sess-a', projectSlug: 'boom', workingDirectory: 'D:/a' },
      });
      const healthy = await createEntry({
        target: { kind: 'session', sessionId: 'sess-b', projectSlug: 'proj', workingDirectory: 'D:/work' },
      });
      resolveImpl = async (slug) => {
        if (slug === 'boom') throw new Error('kaboom');
        return { originalPath: 'D:/work' };
      };
      now += 60_000;
      await service.checkOnce();

      expect(pushCalls).toHaveLength(1);
      expect(pushCalls[0].sessionId).toBe('sess-b');
      const entries = await readEntries();
      const failed = entries.find((e) => e.id === failing.id)!;
      const fired = entries.find((e) => e.id === healthy.id)!;
      expect(failed.status).toBe('failed');
      expect(failed.lastError).toContain('kaboom');
      expect(fired.status).toBe('completed');
    });

    it('a failed recurring firing waits for the NEXT cycle — a 60s retry loop is structurally impossible', async () => {
      await createEntry({ recurrence: { kind: 'interval', hours: 1 } });
      pushResult = { ok: false, kind: 'cap', currentCount: 10 };
      now += 3_600_000;
      await service.checkOnce();

      const [stored] = await readEntries();
      expect(stored.status).toBe('active');
      expect(stored.lastError).toContain('cap');
      expect(stored.nextFireAt).toBe(now + 3_600_000); // advanced past now, not held at the failure

      await service.checkOnce(); // the would-be 60s retry — same now, entry no longer due
      expect(pushCalls).toHaveLength(1);
    });

    it('a successful recurring firing records lastFiredAt and advances', async () => {
      await createEntry({ recurrence: { kind: 'interval', hours: 1 } });
      now += 3_600_000;
      await service.checkOnce();

      const [stored] = await readEntries();
      expect(stored.status).toBe('active');
      expect(stored.lastFiredAt).toBe(now);
      expect(stored.nextFireAt).toBe(now + 3_600_000);
      expect(stored.lastError).toBeUndefined();
    });
  });
});
