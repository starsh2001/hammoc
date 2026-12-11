/**
 * Story 54.1 — boot restore: lock preregistration (Task 1) and the
 * restore-failure lock release (Task 3.2).
 *
 * Fixtures are written straight to disk under a rootOverride (metas + the
 * persisted lock table), so each case pins exactly one lock-table shape.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckpointStore, type InstanceMeta } from '../checkpointStore.js';
import { MockScriptEngine } from '../mockEngine.js';
import { ScriptRunnerRegistry } from '../scriptRunnerRegistry.js';
import { judgeSessionInput, SessionOwnershipLedger } from '../sessionOwnership.js';
import { SCRIPT_RUNNER_ERRORS } from '../errors.js';
import type { PersistedLock } from '../lockTable.js';

const PROJECT = 'boot-restore-tests';

let roots: string[] = [];
beforeEach(() => {
  roots = [];
});
afterEach(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup (Windows file locks)
    }
  }
});

function newRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'hs-boot-restore-'));
  roots.push(root);
  return root;
}

function instance(root: string, id: string, state: InstanceMeta['state'], extra: Partial<InstanceMeta> = {}): void {
  new CheckpointStore(PROJECT, id, root).init({
    scriptName: null,
    displayName: `ad-hoc #${id}`,
    createdAt: '2026-09-26T00:00:00.000Z',
    state,
    initialSource: 'return 1;',
    ...extra,
  });
}

function tearMeta(root: string, id: string): void {
  writeFileSync(join(root, PROJECT, id, 'meta.json'), '{ torn', 'utf8');
}

function writeTable(root: string, table: Record<string, PersistedLock> | string): void {
  writeFileSync(
    join(root, PROJECT, 'session-locks.json'),
    typeof table === 'string' ? table : JSON.stringify(table, null, 2),
    'utf8',
  );
}

function readTable(root: string): string {
  try {
    return readFileSync(join(root, PROJECT, 'session-locks.json'), 'utf8');
  } catch {
    return '(absent)';
  }
}

function snapshot(ledger: SessionOwnershipLedger, sessionIds: string[]) {
  return sessionIds.map((sid) => {
    const owner = ledger.ownerOf(sid);
    return owner
      ? { sid, instanceId: owner.instanceId, member: owner.memberInstanceId, displayName: owner.displayName }
      : { sid, owner: null };
  });
}

const lock = (instanceId: string, memberInstanceId = instanceId, displayName?: string): PersistedLock => ({
  instanceId,
  memberInstanceId,
  ...(displayName ? { displayName } : {}),
});

/** Every fixture shape the preregistration must judge exactly like restore(). */
const FIXTURES: Array<{ name: string; build: (root: string) => void; sessions: string[] }> = [
  {
    name: 'a stopped (paused) instance keeps its lock',
    build: (root) => {
      instance(root, 'paused-1', 'paused');
      writeTable(root, { 's-paused': lock('paused-1', 'paused-1', 'probe #1') });
    },
    sessions: ['s-paused'],
  },
  {
    name: 'a meta still saying running (crash) restores as a held lock',
    build: (root) => {
      instance(root, 'running-1', 'running');
      writeTable(root, { 's-running': lock('running-1') });
    },
    sessions: ['s-running'],
  },
  {
    name: 'an ended tree leaves a stale entry that is dropped',
    build: (root) => {
      instance(root, 'root-done', 'completed');
      instance(root, 'child-done', 'completed', { parentInstanceId: 'root-done', rootInstanceId: 'root-done', depth: 1 });
      writeTable(root, { 's-ended': lock('root-done', 'child-done') });
    },
    sessions: ['s-ended'],
  },
  {
    name: 'an ended member of a LIVE tree keeps its lock',
    build: (root) => {
      instance(root, 'root-live', 'paused');
      instance(root, 'child-ended', 'completed', { parentInstanceId: 'root-live', rootInstanceId: 'root-live', depth: 1 });
      writeTable(root, { 's-live-tree': lock('root-live', 'child-ended') });
    },
    sessions: ['s-live-tree'],
  },
  {
    name: 'a member gone from disk leaves a stale entry',
    build: (root) => {
      instance(root, 'root-x', 'paused');
      writeTable(root, { 's-gone': lock('root-x', 'vanished-member') });
    },
    sessions: ['s-gone'],
  },
  {
    name: 'an unreadable member meta keeps its lock (9th pass)',
    build: (root) => {
      instance(root, 'torn-1', 'paused');
      tearMeta(root, 'torn-1');
      writeTable(root, { 's-torn': lock('torn-1') });
    },
    sessions: ['s-torn'],
  },
  {
    name: 'an unreadable lock table restores nothing and surfaces the fake row',
    build: (root) => {
      instance(root, 'any-1', 'paused');
      writeTable(root, '{ not json');
    },
    sessions: [],
  },
  {
    name: 'an unsafe member id in the table is no instance',
    build: (root) => {
      instance(root, 'root-y', 'paused');
      writeTable(root, { 's-unsafe': lock('root-y', '..') });
    },
    sessions: ['s-unsafe'],
  },
];

describe('54.1 Task 1 — preregistration + full restore = one restore()', () => {
  // Story 63.2: a restart's error-pause stamps a wall-clock stoppedAt — freeze
  // the clock so the two restores compare structurally.
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-09-26T01:00:00.000Z'), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const fixture of FIXTURES) {
    it(fixture.name, () => {
      const single = newRoot();
      fixture.build(single);
      const split = newRoot();
      cpSync(single, split, { recursive: true });

      const ledgerA = new SessionOwnershipLedger();
      const registryA = new ScriptRunnerRegistry(single);
      const listA = registryA.restore(PROJECT, ledgerA);

      const ledgerB = new SessionOwnershipLedger();
      const registryB = new ScriptRunnerRegistry(split);
      registryB.preregisterLocks(PROJECT, ledgerB);
      const listB = registryB.restore(PROJECT, ledgerB);

      expect(snapshot(ledgerB, fixture.sessions)).toEqual(snapshot(ledgerA, fixture.sessions));
      expect(readTable(split)).toBe(readTable(single));
      // Reasons embed the root path — compare them root-relative.
      const failuresOf = (registry: ScriptRunnerRegistry, root: string) =>
        registry.restoreFailures(PROJECT).map((f) => ({ ...f, reason: f.reason.split(root).join('<root>') }));
      expect(failuresOf(registryB, split)).toEqual(failuresOf(registryA, single));
      expect(listB).toEqual(listA);
    });
  }

  it('the preregistration alone already locks the held sessions (no window before the full restore)', () => {
    const root = newRoot();
    instance(root, 'paused-1', 'paused');
    instance(root, 'torn-1', 'paused');
    tearMeta(root, 'torn-1');
    writeTable(root, { 's-paused': lock('paused-1'), 's-torn': lock('torn-1') });
    const ledger = new SessionOwnershipLedger();
    const registry = new ScriptRunnerRegistry(root);
    const failures = registry.preregisterLocks(PROJECT, ledger);
    for (const sessionId of ['s-paused', 's-torn']) {
      const verdict = judgeSessionInput({ sessionId, kind: 'turn' }, ledger);
      expect(verdict.allowed).toBe(false);
    }
    // No project scan ran: the instance list is still empty until restore().
    expect(registry.list(PROJECT)).toEqual([]);
    expect(failures.map((f) => f.instanceId)).toEqual(['torn-1']);
  });

  it('a runner attached after preregistration + restore adopts the stand-in entry', () => {
    const root = newRoot();
    instance(root, 'paused-1', 'paused');
    writeTable(root, { 's-paused': lock('paused-1') });
    const ledger = new SessionOwnershipLedger();
    const registry = new ScriptRunnerRegistry(root);
    registry.preregisterLocks(PROJECT, ledger);
    const standIn = ledger.ownerOf('s-paused');
    registry.restore(PROJECT, ledger);
    expect(ledger.ownerOf('s-paused')).toBe(standIn);
    const runner = registry.attachRunner(PROJECT, 'paused-1', new MockScriptEngine(), { ownershipLedger: ledger })!;
    expect(ledger.ownerOf('s-paused')).not.toBe(standIn);
    expect(runner.ownedSessionIds()).toEqual(['s-paused']);
  });

  it('a project with no directory is a no-op', () => {
    const root = newRoot();
    const ledger = new SessionOwnershipLedger();
    expect(new ScriptRunnerRegistry(root).preregisterLocks(PROJECT, ledger)).toEqual([]);
    expect(ledger.entriesForProject(PROJECT)).toEqual([]);
  });
});

describe('54.1 Task 3.2 — releasing the locks of an unreadable instance', () => {
  function tornFixture() {
    const root = newRoot();
    instance(root, 'torn-1', 'paused');
    tearMeta(root, 'torn-1');
    instance(root, 'live-1', 'paused');
    writeTable(root, {
      's-torn-a': lock('torn-1'),
      's-torn-b': lock('torn-1'),
      's-live': lock('live-1'),
    });
    const ledger = new SessionOwnershipLedger();
    const registry = new ScriptRunnerRegistry(root);
    registry.restore(PROJECT, ledger);
    return { root, ledger, registry };
  }

  it('releases the stand-in locks, drops the table entries, notifies, and stays released on the next restore', () => {
    const { root, ledger, registry } = tornFixture();
    const changes: Array<{ sessionId: string; owner: unknown }> = [];
    ledger.subscribe((c) => changes.push({ sessionId: c.sessionId, owner: c.owner }));

    const released = registry.releaseRestoreFailureLocks(PROJECT, 'torn-1', ledger);

    expect(released.sort()).toEqual(['s-torn-a', 's-torn-b']);
    expect(ledger.isOwned('s-torn-a')).toBe(false);
    expect(ledger.isOwned('s-torn-b')).toBe(false);
    expect(ledger.isOwned('s-live')).toBe(true);
    expect(changes).toEqual([
      { sessionId: expect.stringMatching(/^s-torn-/), owner: null },
      { sessionId: expect.stringMatching(/^s-torn-/), owner: null },
    ]);
    expect(Object.keys(JSON.parse(readTable(root)))).toEqual(['s-live']);

    const ledger2 = new SessionOwnershipLedger();
    new ScriptRunnerRegistry(root).restore(PROJECT, ledger2);
    expect(ledger2.isOwned('s-torn-a')).toBe(false);
    expect(ledger2.isOwned('s-live')).toBe(true);
  });

  it('refuses an id that is not a current restore failure', () => {
    const { ledger, registry } = tornFixture();
    expect(() => registry.releaseRestoreFailureLocks(PROJECT, 'live-1', ledger)).toThrow(
      // RU-15.1 v2 verify13 신규-A: the REST reply is worded from this reason.
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE, refusal: { reason: 'not-restore-failure' } }),
    );
    expect(() => registry.releaseRestoreFailureLocks(PROJECT, '(session-locks)', ledger)).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE }),
    );
    expect(ledger.isOwned('s-live')).toBe(true);
    expect(ledger.isOwned('s-torn-a')).toBe(true);
  });

  it('never takes a lock a live runner holds', () => {
    const { ledger, registry } = tornFixture();
    // A live runner (another tree) re-took one of the torn member's sessions.
    const liveOwner = { ...ledger.ownerOf('s-live')!, instanceId: 'other-tree', memberInstanceId: 'other-tree' };
    ledger.own('s-torn-b', liveOwner);
    const released = registry.releaseRestoreFailureLocks(PROJECT, 'torn-1', ledger);
    expect(released).toEqual(['s-torn-a']);
    expect(ledger.ownerOf('s-torn-b')).toBe(liveOwner);
  });
});

describe('RU-14.2 v2 #9 — a restore-failure row follows the current locks and record folder', () => {
  /** torn-1 holds two stand-in locks, torn-2 is unreadable but never held one,
   * live-1 is a readable paused run with its own lock. */
  function fixture() {
    const root = newRoot();
    instance(root, 'torn-1', 'paused');
    tearMeta(root, 'torn-1');
    instance(root, 'torn-2', 'paused');
    tearMeta(root, 'torn-2');
    instance(root, 'live-1', 'paused');
    writeTable(root, {
      's-torn-a': lock('torn-1'),
      's-torn-b': lock('torn-1'),
      's-live': lock('live-1'),
    });
    const ledger = new SessionOwnershipLedger();
    const registry = new ScriptRunnerRegistry(root);
    registry.restore(PROJECT, ledger);
    return { root, ledger, registry };
  }
  const ids = (rows: Array<{ instanceId: string }>) => rows.map((r) => r.instanceId);

  it('shows only the run with locks to release, and its sessions are the release reach', () => {
    const { ledger, registry } = fixture();
    // The walk's casualty list (logged) still names both unreadable runs.
    expect(ids(registry.restoreFailures(PROJECT)).sort()).toEqual(['torn-1', 'torn-2']);
    const rows = registry.pendingRestoreFailures(PROJECT, ledger);
    expect(ids(rows)).toEqual(['torn-1']);
    expect(rows[0].sessionIds!.sort()).toEqual(['s-torn-a', 's-torn-b']);
  });

  it('a released run leaves the list; releasing it again is refused', () => {
    const { ledger, registry } = fixture();
    expect(registry.releaseRestoreFailureLocks(PROJECT, 'torn-1', ledger).sort()).toEqual(['s-torn-a', 's-torn-b']);
    expect(registry.pendingRestoreFailures(PROJECT, ledger)).toEqual([]);
    expect(() => registry.releaseRestoreFailureLocks(PROJECT, 'torn-1', ledger)).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE }),
    );
  });

  it('a released run does not come back on the next restore (its record still unreadable)', () => {
    const { root, ledger, registry } = fixture();
    registry.releaseRestoreFailureLocks(PROJECT, 'torn-1', ledger);
    const ledger2 = new SessionOwnershipLedger();
    const registry2 = new ScriptRunnerRegistry(root);
    registry2.restore(PROJECT, ledger2);
    expect(ids(registry2.restoreFailures(PROJECT))).toContain('torn-1');
    expect(registry2.pendingRestoreFailures(PROJECT, ledger2)).toEqual([]);
  });

  it('a deleted record folder drops the row and releases its stand-in locks (table first, then ledger)', () => {
    const { root, ledger, registry } = fixture();
    rmSync(join(root, PROJECT, 'torn-1'), { recursive: true, force: true });
    expect(registry.pendingRestoreFailures(PROJECT, ledger)).toEqual([]);
    expect(ledger.isOwned('s-torn-a')).toBe(false);
    expect(ledger.isOwned('s-torn-b')).toBe(false);
    expect(ledger.isOwned('s-live')).toBe(true);
    expect(Object.keys(JSON.parse(readTable(root)))).toEqual(['s-live']);
  });

  it('verify5 B: releasing a row whose record folder was deleted meanwhile succeeds with the locks freed', () => {
    const { root, ledger, registry } = fixture();
    rmSync(join(root, PROJECT, 'torn-1'), { recursive: true, force: true });
    // The screen still shows the row; its release is not "nothing to release".
    expect(registry.releaseRestoreFailureLocks(PROJECT, 'torn-1', ledger).sort()).toEqual(['s-torn-a', 's-torn-b']);
    expect(ledger.isOwned('s-torn-a')).toBe(false);
    expect(Object.keys(JSON.parse(readTable(root)))).toEqual(['s-live']);
    expect(() => registry.releaseRestoreFailureLocks(PROJECT, 'torn-1', ledger)).toThrow(
      expect.objectContaining({ code: SCRIPT_RUNNER_ERRORS.INVALID_STATE }),
    );
  });

  it('verify5 B: a read that releases a vanished run tells the change listener; a read that releases nothing does not', () => {
    const { root, ledger, registry } = fixture();
    const heard: string[] = [];
    registry.setRestoreFailuresChangeListener((slug) => heard.push(slug));
    registry.pendingRestoreFailures(PROJECT, ledger);
    expect(heard).toEqual([]);
    rmSync(join(root, PROJECT, 'torn-1'), { recursive: true, force: true });
    registry.pendingRestoreFailures(PROJECT, ledger);
    expect(heard).toEqual([PROJECT]);
    registry.pendingRestoreFailures(PROJECT, ledger);
    expect(heard).toEqual([PROJECT]);
  });

  it('a deleted root folder keeps the row for the locks a member still on disk holds', () => {
    const root = newRoot();
    instance(root, 'torn-root', 'paused');
    tearMeta(root, 'torn-root');
    instance(root, 'child-1', 'paused', { parentInstanceId: 'torn-root', rootInstanceId: 'torn-root', depth: 1 });
    writeTable(root, { 's-root': lock('torn-root'), 's-child': lock('torn-root', 'child-1') });
    const ledger = new SessionOwnershipLedger();
    const registry = new ScriptRunnerRegistry(root);
    registry.restore(PROJECT, ledger);
    rmSync(join(root, PROJECT, 'torn-root'), { recursive: true, force: true });
    const rows = registry.pendingRestoreFailures(PROJECT, ledger);
    expect(rows).toEqual([expect.objectContaining({ instanceId: 'torn-root', sessionIds: ['s-child'] })]);
    expect(ledger.isOwned('s-root')).toBe(false);
    expect(ledger.isOwned('s-child')).toBe(true);
  });

  it('a row whose locks a live runner re-took leaves the list', () => {
    const { ledger, registry } = fixture();
    const liveOwner = { ...ledger.ownerOf('s-live')!, instanceId: 'other-tree', memberInstanceId: 'other-tree' };
    ledger.own('s-torn-a', liveOwner);
    ledger.own('s-torn-b', liveOwner);
    expect(registry.pendingRestoreFailures(PROJECT, ledger)).toEqual([]);
  });

  it('an unreadable lock table is "unknown", not "none" — every row stays', () => {
    const { root, ledger, registry } = fixture();
    writeTable(root, '{ torn table');
    expect(ids(registry.pendingRestoreFailures(PROJECT, ledger)).sort()).toEqual(['torn-1', 'torn-2']);
  });
});
