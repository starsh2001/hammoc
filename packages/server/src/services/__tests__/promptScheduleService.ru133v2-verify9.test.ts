/**
 * RU-13.3 v2 verify9 신규-a (docs/code-review/RU-13.3.verify9.v2.md): a firing that overlaps a
 * relocation of its project — opened during an earlier slow firing of the same tick — must not
 * read the move as "the target is gone". It is deferred (the claim undone, nothing told) and
 * fires at the project's new place on a later tick, once or recurring (Story BS-35 AC12).
 * Same isolation as promptScheduleService.test.ts: HAMMOC_HOME_OVERRIDE, injected seams.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PromptScheduleEntry } from '@hammoc/shared';
import type { ScheduleFailureNotificationInput } from '../notificationService.js';
import { PromptScheduleService, type PromptScheduleCreateInput } from '../promptScheduleService.js';
import { relocationGate } from '../projectRelocationGate.js';

vi.mock('../../utils/logger.js', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn(), verbose: vi.fn() }),
}));
vi.mock('../../handlers/websocket.js', () => ({
  pushChainItems: vi.fn(),
  spawnSessionTurn: vi.fn(),
  isSessionStreaming: vi.fn(),
  getSessionPermissionMode: vi.fn(),
}));
vi.mock('../sessionService.js', () => ({ sessionService: {} }));
vi.mock('../projectService.js', () => ({ projectService: {} }));
vi.mock('../scriptRunnerHubService.js', () => ({ scriptRunnerHub: {} }));
vi.mock('../scriptRunner/scriptRunnerRegistry.js', () => ({ sharedScriptRunnerRegistry: {} }));

const BASE = 1_800_000_000_000;
const HOUR = 3_600_000;
const OTHER = path.resolve('/work/other');
const P = path.resolve('/work/my_app');
const P_MOVED = path.resolve('/moved/app');
const P_FOLDED = path.resolve('/work/my-app');
const SLUG = 'C--work-my-app';
const SLUG_MOVED = 'C--moved-app';

describe('RU-13.3 v2 verify9 신규-a — a relocation overlapping a firing', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let pushes: string[];
  let failures: ScheduleFailureNotificationInput[];
  /** slug → the registration resolve finds now. */
  let registry: Map<string, string>;
  /** Runs inside the earlier firing (the slow new-session start of another project). */
  let duringEarlierFiring: () => Promise<void>;

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');
  const readEntries = async (): Promise<PromptScheduleEntry[]> =>
    (JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] }).entries;
  const byId = async (id: string) => (await readEntries()).find((e) => e.id === id)!;

  /** What the relocation tool's apply does to the ledger, under the same ledger lock. */
  const rewriteTargets = (slug: string, workingDirectory: string) =>
    service.runWithLedgerLock(async () => {
      const file = JSON.parse(await fs.readFile(ledgerPath(), 'utf-8')) as { entries: PromptScheduleEntry[] };
      for (const e of file.entries) {
        if (e.target.projectSlug !== SLUG) continue;
        e.target.projectSlug = slug;
        if ('workingDirectory' in e.target) e.target.workingDirectory = workingDirectory;
      }
      await fs.writeFile(ledgerPath(), JSON.stringify(file, null, 2), 'utf-8');
    });

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-ru133-v9-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    pushes = [];
    failures = [];
    registry = new Map([
      ['C--work-other', OTHER],
      [SLUG, P],
    ]);
    duringEarlierFiring = async () => {};
    service = new PromptScheduleService({
      chain: {
        push: (sessionId) => {
          pushes.push(sessionId);
          return { ok: true, chainLength: 1 };
        },
      },
      spawn: {
        run: async () => {
          await duringEarlierFiring();
          return { ok: true, sessionId: 'spawned-1' };
        },
      },
      notify: {
        limitAutoResume: async () => {},
        scheduleFailed: async (input) => {
          failures.push(input);
        },
      },
      session: { isStreaming: () => false, exists: async () => true, getLiveMode: () => undefined },
      project: {
        resolve: async (slug) => {
          const originalPath = registry.get(slug);
          return originalPath ? { originalPath } : null;
        },
        getEffectivePermissionMode: async () => 'bypassPermissions',
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({ approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' }),
      },
      now: () => now,
    });
  });

  afterEach(async () => {
    relocationGate.exit('move-1');
    service.resetForTests();
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(home, { recursive: true, force: true });
  });

  const book = async (over: Partial<PromptScheduleCreateInput> = {}): Promise<PromptScheduleEntry> => {
    const created = await service.create({
      prompt: 'daily report',
      target: { kind: 'session', sessionId: 'sess-1', projectSlug: SLUG, workingDirectory: P },
      recurrence: { kind: 'interval', hours: 1 },
      authorityMode: 'bypassPermissions',
      origin: 'user',
      ...over,
    });
    if (!created.ok) throw new Error(`create refused: ${created.kind}`);
    return created.entry;
  };

  /** The earlier firing of the tick: another project's new conversation, booked first. */
  const bookEarlier = () =>
    book({ target: { kind: 'new-session', projectSlug: 'C--work-other', workingDirectory: OTHER } });

  it('a move whose window opens during an earlier firing defers the entries, once or recurring', async () => {
    await bookEarlier();
    const recurring = await book();
    const once = await book({ recurrence: { kind: 'once', at: now + HOUR } });
    duringEarlierFiring = async () => {
      // The move enters its window and has already moved P's records: P resolves to nothing.
      relocationGate.enter({ relocationId: 'move-1', slugs: [SLUG, SLUG_MOVED], paths: [P, P_MOVED] });
      registry.delete(SLUG);
    };
    now += HOUR;
    await service.checkOnce();

    expect(pushes).toEqual([]);
    expect(failures).toEqual([]);
    for (const id of [recurring.id, once.id]) {
      const after = await byId(id);
      expect(after.status).toBe('active');
      expect(after.nextFireAt).toBeLessThanOrEqual(now);
      expect(after.lastError).toBeUndefined();
    }

    // The move finishes: records and ledger now name the new place, and the window closes.
    await rewriteTargets(SLUG_MOVED, P_MOVED);
    registry.set(SLUG_MOVED, P_MOVED);
    relocationGate.exit('move-1');
    duringEarlierFiring = async () => {};
    await service.checkOnce();
    expect(pushes).toEqual(['sess-1', 'sess-1']);
    expect(failures).toEqual([]);
    expect((await byId(recurring.id)).status).toBe('active');
    expect((await byId(once.id)).status).toBe('completed');
  });

  it('a move that finishes during an earlier firing defers the entry it rewrote', async () => {
    await bookEarlier();
    const entry = await book();
    duringEarlierFiring = async () => {
      // The whole move — window, apply (records + ledger), window closed — inside the firing.
      registry.delete(SLUG);
      registry.set(SLUG_MOVED, P_MOVED);
      await rewriteTargets(SLUG_MOVED, P_MOVED);
    };
    now += HOUR;
    await service.checkOnce();

    const after = await byId(entry.id);
    expect(after.status).toBe('active');
    expect(after.target.projectSlug).toBe(SLUG_MOVED);
    expect(after.nextFireAt).toBeLessThanOrEqual(now);
    expect(failures).toEqual([]);

    duringEarlierFiring = async () => {};
    await service.checkOnce();
    expect(pushes).toEqual(['sess-1']);
    expect(failures).toEqual([]);
  });

  it('a move folding to the same slug defers the entry instead of reading it as another project', async () => {
    await bookEarlier();
    const entry = await book();
    duringEarlierFiring = async () => {
      registry.set(SLUG, P_FOLDED);
      await rewriteTargets(SLUG, P_FOLDED);
    };
    now += HOUR;
    await service.checkOnce();

    const after = await byId(entry.id);
    expect(after.status).toBe('active');
    expect(after.nextFireAt).toBeLessThanOrEqual(now);
    expect(failures).toEqual([]);

    duringEarlierFiring = async () => {};
    await service.checkOnce();
    expect(pushes).toEqual(['sess-1']);
  });

  it('a project really deleted, with no move about, still ends its recurring reservation', async () => {
    await bookEarlier();
    const entry = await book();
    duringEarlierFiring = async () => {
      registry.delete(SLUG);
    };
    now += HOUR;
    await service.checkOnce();
    expect((await byId(entry.id)).status).toBe('failed');
    expect(failures).toHaveLength(1);
  });
});
