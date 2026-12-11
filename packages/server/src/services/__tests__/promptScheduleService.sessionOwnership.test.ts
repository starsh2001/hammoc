/**
 * Story 53.1 → Story 59.4 — the scheduler's session-target firing into a
 * conversation a run holds. Since 59.4 it is no longer refused: a user's or a
 * tool's schedule is recorded as an interjection (source 'schedule') before
 * it is queued; a person's usage-limit auto-resume is a continuation (never
 * recorded). Sibling of the 50.1 suite: same injected seams and
 * HAMMOC_HOME_OVERRIDE isolation; ownership reads the module-SHARED ledger,
 * so a fake owner is registered there and released after each test. A
 * firing that cannot be delivered rides the existing fire-failure record
 * (status 'failed' + lastError), never a silent skip.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PromptScheduleEntry, PromptScheduleOrigin, RunnerInterjectionSource } from '@hammoc/shared';
import { PromptScheduleService, type PromptScheduleCreateInput } from '../promptScheduleService.js';
import { sharedSessionOwnershipLedger } from '../scriptRunner/sessionOwnership.js';
import type { PushChainItemsResult } from '../../handlers/websocket.js';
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

const BASE = 1_800_000_000_000;
const OWNER_INSTANCE_ID = 'inst-53-sched';
const OWNER_DISPLAY_NAME = 'schedule-guard #3';
const SCHEDULE_SOURCE: RunnerInterjectionSource = { by: 'schedule', via: 'queued', promptHead: 'do the thing' };

describe('promptScheduleService × run-held conversations (Story 59.4, AC3)', () => {
  let home: string;
  let now: number;
  let service: PromptScheduleService;
  let pushCalls: Array<{ sessionId: string; opts: Record<string, unknown> }>;
  let pushResult: PushChainItemsResult;
  let checkResult: PushChainItemsResult;
  let recordOk: boolean;
  let records: Array<{ sessionId: string; itemIds: readonly string[]; source: RunnerInterjectionSource }>;
  let withdrawn: Array<{ sessionId: string; itemIds: readonly string[] }>;

  const ledgerPath = () => path.join(home, '.hammoc', 'prompt-schedule.json');

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-sched-own-'));
    process.env.HAMMOC_HOME_OVERRIDE = home;
    now = BASE;
    pushCalls = [];
    pushResult = { ok: true, chainLength: 1 };
    checkResult = { ok: true, chainLength: 0 };
    recordOk = true;
    records = [];
    withdrawn = [];

    service = new PromptScheduleService({
      chain: {
        push: (sessionId, _prompts, opts) => {
          pushCalls.push({ sessionId, opts: opts as Record<string, unknown> });
          return pushResult;
        },
      },
      // The notices stay in the test (RU-13.3 v2 #7 tells a refused firing): the production
      // seam would read the test home while afterEach removes it.
      notify: { limitAutoResume: async () => {}, scheduleFailed: async () => {} },
      interjection: {
        check: () => checkResult,
        newItemId: () => 'item-1',
        record: async (sessionId, itemIds, source) => {
          records.push({ sessionId, itemIds, source });
          return recordOk;
        },
        withdraw: (sessionId, itemIds) => {
          withdrawn.push({ sessionId, itemIds });
        },
      },
      session: {
        isStreaming: () => false,
        exists: async () => true,
        getLiveMode: () => undefined,
      },
      project: {
        resolve: async () => ({ originalPath: 'D:/work' }),
        getEffectivePermissionMode: async () => 'auto',
        getEffectiveProvider: async () => 'claude',
        getEffectiveCodexDefaults: async () => ({
          approvalPolicy: 'untrusted',
          sandboxPolicy: 'workspace-write',
        }),
      },
      now: () => now,
    });
  });

  afterEach(async () => {
    sharedSessionOwnershipLedger.releaseAllOwnedBy(OWNER_INSTANCE_ID);
    relocationGate.resetForTests();
    service.resetForTests();
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(home, { recursive: true, force: true });
  });

  const createEntry = async (origin: PromptScheduleOrigin = 'user'): Promise<PromptScheduleEntry> => {
    const input: PromptScheduleCreateInput = {
      prompt: 'do the thing',
      target: { kind: 'session', sessionId: 'sess-owned', projectSlug: 'proj', workingDirectory: 'D:/work' },
      recurrence: { kind: 'once', at: now + 60_000 },
      authorityMode: 'auto',
      origin,
    };
    const result = await service.create(input);
    if (!result.ok) throw new Error(`create refused: ${JSON.stringify(result)}`);
    return result.entry;
  };

  const ownTarget = () =>
    sharedSessionOwnershipLedger.own('sess-owned', {
      instanceId: OWNER_INSTANCE_ID,
      projectSlug: 'proj',
      displayName: OWNER_DISPLAY_NAME,
      hooks: { pendingRequestId: () => undefined },
    });

  const fire = async () => {
    now += 60_000;
    await service.checkOnce();
  };

  const readEntries = async (): Promise<PromptScheduleEntry[]> => {
    const raw = await fs.readFile(ledgerPath(), 'utf-8');
    return (JSON.parse(raw) as { entries: PromptScheduleEntry[] }).entries;
  };

  it('a firing into a held conversation is recorded as an interjection, then queued under that id', async () => {
    await createEntry();
    ownTarget();
    await fire();

    expect(records).toEqual([{ sessionId: 'sess-owned', itemIds: ['item-1'], source: SCHEDULE_SOURCE }]);
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0].opts).toMatchObject({ itemIds: ['item-1'], interjectionSource: SCHEDULE_SOURCE });
    expect((await readEntries())[0].status).toBe('completed');
  });

  it('a failed record delivers nothing and lands in the fire-failure record', async () => {
    await createEntry();
    ownTarget();
    recordOk = false;
    await fire();

    expect(pushCalls).toHaveLength(0);
    const [stored] = await readEntries();
    expect(stored.status).toBe('failed');
    expect(stored.lastError).toContain(OWNER_DISPLAY_NAME);
    expect(stored.lastError).toContain('could not be recorded');
  });

  it('a push the chain would refuse is never recorded (no false stop)', async () => {
    await createEntry();
    ownTarget();
    checkResult = { ok: false, kind: 'cap', currentCount: 10, cap: 10 };
    await fire();

    expect(records).toHaveLength(0);
    expect(pushCalls).toHaveLength(0);
    expect((await readEntries())[0].lastError).toContain('item cap');
  });

  it('a push refused after the record withdraws the cause and records the failure', async () => {
    await createEntry();
    ownTarget();
    pushResult = { ok: false, kind: 'cap', currentCount: 10, cap: 10 };
    await fire();

    expect(records).toHaveLength(1);
    expect(withdrawn).toEqual([{ sessionId: 'sess-owned', itemIds: ['item-1'] }]);
    expect((await readEntries())[0].status).toBe('failed');
  });

  it('a relocation window opened while the record awaited withdraws the cause', async () => {
    await createEntry();
    ownTarget();
    const inner = service['deps'].interjection!.record;
    service['deps'].interjection!.record = async (sessionId, itemIds, source) => {
      relocationGate.enter({ relocationId: 'r-59', slugs: ['proj'], paths: [] });
      return inner(sessionId, itemIds, source);
    };
    await fire();

    expect(pushCalls).toHaveLength(0);
    expect(withdrawn).toEqual([{ sessionId: 'sess-owned', itemIds: ['item-1'] }]);
  });

  it("a person's usage-limit auto-resume is a continuation — never recorded (detail 4)", async () => {
    await createEntry('limit-auto-resume');
    ownTarget();
    await fire();

    expect(records).toHaveLength(0);
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0].opts).toMatchObject({ personOrigin: true });
    expect(pushCalls[0].opts).not.toHaveProperty('interjectionSource');
  });

  it('an unheld target fires as before, with its source and no hub call (regression 0)', async () => {
    await createEntry();
    await fire();
    expect(records).toHaveLength(0);
    expect(pushCalls).toHaveLength(1);
    expect(pushCalls[0].opts).toMatchObject({ interjectionSource: SCHEDULE_SOURCE });
    expect(pushCalls[0].opts).not.toHaveProperty('itemIds');
  });
});
