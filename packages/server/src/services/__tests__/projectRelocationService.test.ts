/**
 * Story BS-35 — projectRelocationService unit tests (the tool and every server seam
 * faked): blockers, self-protection, path rules, the note rules, the pre-response stage
 * order and its unwinding on every exit, the single run, undo's own-journal exception,
 * the success cleanup and the failure resync, and the unfinished-move set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OWN_WRITES_FILE, ProjectRelocationService, slugRecordConflict, sortNotes, summarizeProviders, type RelocationDeps } from '../projectRelocationService.js';
import { relocationGate } from '../projectRelocationGate.js';
import type { AgentRepoMove, MovePlan, MoveSummary, PlanNote } from '../agentRepoMoveBundle.js';
import { encodeClaudeProjectSlug, legacyClaudeProjectSlugs, movedClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';
import { joinRunnerRecords, runnerRecordsJoinProblem } from '../scriptRunner/projectDirJoin.js';
import { forgottenMoveSettlesIdle, registerForgottenMoveSettler, resetForgottenMoveSettlesForTests, retryForgottenMoveSettle, settleForgottenMoves } from '../../utils/slugRecordAside.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bs35-unit-'));
const FROM = path.join(tmp, 'proj');
const TO = path.join(tmp, 'moved', 'proj2');
const FROM_SLUG = 'from-slug';
const TO_SLUG = 'to-slug';
/** The destination slug Hammoc derives before the tool has planned (the fake tool answers TO_SLUG). */
fs.mkdirSync(FROM, { recursive: true });
fs.mkdirSync(path.dirname(TO), { recursive: true });
const PROVISIONAL = movedClaudeProjectSlug(FROM, FROM, path.resolve(TO));

function plan(over: Partial<MovePlan> = {}): MovePlan {
  return {
    version: '0.2.0',
    from: FROM,
    to: TO,
    home: tmp,
    codexHome: path.join(tmp, '.codex'),
    hammocHome: path.join(tmp, '.hammoc'),
    platform: process.platform,
    ci: process.platform === 'win32',
    lenient: true,
    caseOnly: false,
    alreadyMoved: false,
    minimal: false,
    ops: [
      { phase: 'move', provider: 'repo', kind: 'move-dir', from: FROM, to: TO, label: 'move the repository folder' },
      { phase: 'rename', provider: 'claude', kind: 'rename', label: 'projects\\a -> b' },
      { phase: 'rewrite', provider: 'claude', kind: 'rewrite', count: 3, bytes: 10, label: 'projects\\b\\s1.jsonl' },
      { phase: 'sqlite', provider: 'codex', kind: 'sqlite', count: 2, label: 'state_5.sqlite threads.cwd' },
    ],
    notes: [],
    summaries: { claude: '1 project folder(s)', codex: '1 indexed thread(s)' },
    mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [] },
    slug: { from: FROM_SLUG, to: TO_SLUG },
    backupBytes: 10,
    blocked: false,
    ...over,
  } as MovePlan;
}

function summary(over: Partial<MoveSummary> = {}): MoveSummary {
  return {
    id: 'j1',
    from: FROM,
    to: TO,
    status: 'done',
    startedAt: '2026-10-10T00:00:00Z',
    finishedAt: '2026-10-10T00:00:01Z',
    undoneAt: null,
    slug: { from: FROM_SLUG, to: TO_SLUG },
    backupBytes: 10,
    backupForgotten: false,
    undoable: true,
    interrupted: false,
    ...over,
  };
}

interface Harness {
  deps: RelocationDeps;
  calls: string[];
  tool: {
    planMove: ReturnType<typeof vi.fn>;
    applyMove: ReturnType<typeof vi.fn>;
    undoMove: ReturnType<typeof vi.fn>;
    listMoves: ReturnType<typeof vi.fn>;
    forgetMove: ReturnType<typeof vi.fn>;
  };
  state: {
    activity: { activeTurns: number; chainItems: number };
    terminals: number;
    runners: number;
    backupBusy: boolean;
    resident: string[];
    orphans: string[];
    background: number;
    survival: boolean;
    freeBytes: number | null;
    skipped: string[];
    protectedRoots: string[];
    ownedRoots: string[];
    nested: Array<{ projectSlug: string; projectPath: string }>;
  };
  events: Array<{ event: string; data: Record<string, unknown> }>;
}

/** The transcript reader's contract on these small files: the last timestamped record before `beforeMs`. */
function stampBefore(file: string, beforeMs: number): number | null {
  let lines: string[];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
  } catch {
    return null;
  }
  const stamps = lines.map((l) => {
    try {
      return Date.parse((JSON.parse(l) as { timestamp?: string }).timestamp ?? '');
    } catch {
      return NaN;
    }
  }).filter((t) => !Number.isNaN(t) && t < beforeMs);
  return stamps.length > 0 ? stamps[stamps.length - 1] : null;
}

/** A conversation record written at `ms`. */
const lineAt = (ms: number, type = 'assistant') => `${JSON.stringify({ type, timestamp: new Date(ms).toISOString() })}\n`;

function harness(): Harness {
  const calls: string[] = [];
  const events: Harness['events'] = [];
  const state: Harness['state'] = {
    activity: { activeTurns: 0, chainItems: 0 },
    terminals: 0,
    runners: 0,
    backupBusy: false,
    resident: [],
    orphans: [],
    background: 0,
    survival: true,
    freeBytes: 1_000_000,
    skipped: [],
    protectedRoots: [path.join(tmp, 'hammoc-server')],
    ownedRoots: [path.join(tmp, 'hammoc-server')],
    nested: [],
  };
  const tool = {
    planMove: vi.fn(async () => plan()),
    applyMove: vi.fn(async (_p: MovePlan, o?: { log?: (op: unknown, pr: { index: number; total: number }) => void }) => {
      calls.push('tool:apply');
      o?.log?.({ label: 'move the repository folder', provider: 'repo', kind: 'move-dir' }, { index: 0, total: 1 });
      return { journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: FROM_SLUG, to: TO_SLUG }, backupBytes: 10 };
    }),
    undoMove: vi.fn(async () => {
      calls.push('tool:undo');
      return { journalId: 'j1', from: TO, to: FROM, status: 'rolled-back', slug: { from: TO_SLUG, to: FROM_SLUG }, failures: [], notes: [] };
    }),
    listMoves: vi.fn(async () => [summary()]),
    undoFolderStep: vi.fn(async (): Promise<unknown> => null),
    forgetMove: vi.fn(async () => ({ journalId: 'j1', freedBytes: 10 })),
  };
  const deps: RelocationDeps = {
    loadTool: async () => tool as unknown as AgentRepoMove,
    homes: () => ({ home: tmp, codexHome: path.join(tmp, '.codex'), hammocHome: path.join(tmp, '.hammoc') }),
    claudeProjectsDir: () => path.join(tmp, '.claude', 'projects'),
    selfProtectedRoots: () => state.protectedRoots,
    selfOwnedRoots: () => state.ownedRoots,
    nestedProjects: async () => state.nested,
    canonicalSlug: async (slug) => (slug === FROM_SLUG || slug === TO_SLUG ? slug : null),
    resolveProjectPath: async (slug) => (slug === FROM_SLUG ? FROM : TO),
    registerLongSpelling: async () => {},
    moveEngineEntry: async (from, to) => {
      calls.push(`engine-entry:${from}->${to}`);
    },
    // The fakes report activity for the project's own slug only (the destination is empty).
    activity: (slug) => {
      calls.push('check:state');
      return slug === FROM_SLUG ? state.activity : { activeTurns: 0, chainItems: 0 };
    },
    terminals: (slug) => (slug === FROM_SLUG ? state.terminals : 0),
    liveRunnerInstances: (slug) => (slug === FROM_SLUG ? state.runners : 0),
    backupBusy: () => state.backupBusy,
    residentSessions: () => state.resident,
    adoptedOrphanSessions: () => state.orphans,
    sessionBelongsTo: () => true,
    liveBackgroundTasks: async () => {
      calls.push('check:background');
      return state.background;
    },
    survivalEnabled: async () => state.survival,
    hammocWroteTranscript: () => false,
    transcriptActivity: stampBefore,
    closingWrites: () => ({ closing: [], resident: [], ended: [] }),
    freeBytes: async () => state.freeBytes,
    settleRequests: async () => {
      calls.push('settle:requests');
    },
    holdMethodologyLock: async (slug) => {
      calls.push(`lock:${slug}`);
      return () => calls.push(`unlock:${slug}`);
    },
    recycleEngines: async () => {
      calls.push('recycle');
      return { recycled: [], skipped: state.skipped };
    },
    pauseWatchers: () => calls.push('watch:pause'),
    resumeWatchers: async (slugs, user) => {
      calls.push(`watch:resume:${slugs.join(',')}:${user}`);
    },
    forgetPausedWatchers: (slugs) => calls.push(`watch:forget:${slugs.join(',')}`),
    settleCaches: async () => {
      calls.push('settle');
    },
    withLedgerLock: async (fn) => {
      calls.push('ledger:lock');
      try {
        return await fn();
      } finally {
        calls.push('ledger:unlock');
      }
    },
    unloadRunners: (slug) => calls.push(`runners:unload:${slug}`),
    reloadRunners: async (slug) => {
      calls.push(`runners:reload:${slug}`);
    },
    relocateSessionMap: (a, b) => calls.push(`map:${a}->${b}`),
    relocateSelections: (a, b) => calls.push(`selections:${a}->${b}`),
    relocatePendingCodex: () => calls.push('codex:park'),
    invalidateCodexCache: async (slug) => {
      calls.push(`cache:codex:${slug}`);
    },
    // Story 66.2: resolves a turn later, as removing the on-disk copies does — the cleanup waits for it.
    invalidateClaudeCache: async (dir) => {
      calls.push(`cache:claude:${path.basename(dir)}`);
      await new Promise((resolve) => setImmediate(resolve));
      calls.push(`cache:claude:${path.basename(dir)}:gone`);
    },
    dropSessionBuffers: () => calls.push('buffers:drop'),
    relocateRunnerObserver: () => calls.push('observer'),
    relocateRunnerWatches: (m) => calls.push(`watches:${m.fromSlug}->${m.toSlug}`),
    relocateNews: (a, b) => calls.push(`news:${a}->${b}`),
    settleRecords: async (paths) => {
      calls.push(`records:settle:${paths.join(',')}`);
    },
    relocateRecordOwners: async (m) => {
      calls.push(`guarded-owner:${m.fromPath}->${m.toPath}`);
    },
    setAsideArrivals: async (moves) => {
      calls.push(`records:arrivals:${moves.map((m) => `${m.fromPath}->${m.toPath}`).join(',')}`);
      return [];
    },
    setAsideBeforeRetry: async (journalId, originPaths) => {
      calls.push(`records:retry:${journalId}:${originPaths.join(',')}`);
      return [];
    },
    rehardenLedger: async () => {
      calls.push('ledger:harden');
    },
    emit: ((event: string, data: Record<string, unknown>) => {
      calls.push(`emit:${event}`);
      events.push({ event, data });
    }) as RelocationDeps['emit'],
    now: () => Date.now(),
  };
  return { deps, calls, tool, state, events };
}

beforeEach(() => relocationGate.resetForTests());
afterEach(() => relocationGate.resetForTests());

describe('note rules (AC4) and per-tool summary', () => {
  const n = (code: string, level: PlanNote['level'], provider = 'claude'): PlanNote => ({ code, level, provider, message: `${code} text` } as PlanNote);

  it('blocks on error notes and the two left-behind warnings, hides the Hammoc-running notes, keeps the rest', () => {
    const r = sortNotes([
      n('HAMMOC_SERVER_RUNNING', 'warn', 'hammoc'),
      n('HAMMOC_RESTART_NEEDED', 'warn', 'hammoc'),
      n('HAMMOC_RUNNER_DIR_CONFLICT', 'warn', 'hammoc'),
      n('HAMMOC_ARCHIVE_DIR_CONFLICT', 'warn', 'hammoc'),
      n('CLAUDE_MERGE_CONFLICT', 'error'),
      n('DOCS_MENTION_OLD_PATH', 'info', 'project'),
      n('SOMETHING_NEW', 'warn', 'git'),
      n('RECENT_SESSION_WRITE', 'error'),
    ]);
    expect(r.blockers.map((b) => b.code)).toEqual(['HAMMOC_RUNNER_DIR_CONFLICT', 'HAMMOC_ARCHIVE_DIR_CONFLICT', 'CLAUDE_MERGE_CONFLICT']);
    expect(r.notes.map((x) => x.code)).toEqual(['DOCS_MENTION_OLD_PATH', 'SOMETHING_NEW', 'RECENT_SESSION_WRITE']);
    expect(r.notes.find((x) => x.code === 'SOMETHING_NEW')).toMatchObject({ level: 'warn', message: 'SOMETHING_NEW text' });
    expect(r.recentWrites).toBe(true);
  });

  it('counts files and replacements per tool', () => {
    expect(summarizeProviders(plan())).toEqual([
      { provider: 'repo', files: 1, replacements: 0 },
      { provider: 'claude', files: 2, replacements: 3, summary: '1 project folder(s)' },
      { provider: 'codex', files: 1, replacements: 2, summary: '1 indexed thread(s)' },
    ]);
  });
});

describe('plan (AC4–8)', () => {
  it('previews counts, backup size and no blockers', async () => {
    const h = harness();
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    expect(res.plan).toMatchObject({ fromSlug: FROM_SLUG, toSlug: TO_SLUG, backupBytes: 10, canApply: true, needsConfirmation: false, blockers: [] });
    expect(h.tool.planMove).toHaveBeenCalledWith(expect.objectContaining({ from: FROM, to: TO, force: false, home: tmp }));
  });

  it('RU-09.1.2 v2 #55: tells the tool the Claude config folder Hammoc reads the conversations from', async () => {
    const h = harness();
    const configDir = path.join(tmp, 'claude-alt'); // CLAUDE_CONFIG_DIR, off the home
    const deps: RelocationDeps = {
      ...h.deps,
      homes: () => ({ ...h.deps.homes(), claudeHome: configDir }),
      claudeProjectsDir: () => path.join(configDir, 'projects'),
    };
    const res = await new ProjectRelocationService(deps).plan(FROM_SLUG, TO);
    expect(res.plan).toBeDefined();
    expect(h.tool.planMove).toHaveBeenCalledWith(expect.objectContaining({ from: FROM, to: TO, home: tmp, claudeHome: configDir }));
  });

  it('RU-09.1.2 v2 verify36 new-A: names no Claude config folder when CLAUDE_CONFIG_DIR names none, so the tool keeps ~/.claude.json in the home', async () => {
    const h = harness();
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    expect(res.plan).toBeDefined();
    expect(h.tool.planMove).toHaveBeenCalled();
    for (const [options] of h.tool.planMove.mock.calls) expect(options).not.toHaveProperty('claudeHome');
  });

  it('rejects a relative destination, a missing parent, and tool path codes', async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    expect(await s.plan(FROM_SLUG, 'relative/dir')).toMatchObject({ rejected: 'invalid-path', details: { code: 'NOT_ABSOLUTE' } });
    expect(await s.plan(FROM_SLUG, path.join(tmp, 'nope', 'x'))).toMatchObject({ rejected: 'invalid-path', details: { code: 'PARENT_MISSING' } });
    h.tool.planMove.mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 'DEST_EXISTS' }));
    expect(await s.plan(FROM_SLUG, TO)).toMatchObject({ rejected: 'invalid-path', details: { code: 'DEST_EXISTS' } });
    h.tool.planMove.mockRejectedValueOnce(Object.assign(new Error('both'), { code: 'CLAUDE_MERGE_CONFLICT' }));
    expect(await s.plan(FROM_SLUG, TO)).toMatchObject({ rejected: 'plan-failed', details: { code: 'CLAUDE_MERGE_CONFLICT' } });
    expect(await s.plan('unknown', TO)).toMatchObject({ rejected: 'not-found' });
  });

  it('refuses a same, nested or existing destination itself, before the tool plans (AC5)', async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    const taken = path.join(tmp, 'taken');
    fs.mkdirSync(taken, { recursive: true });
    expect(await s.plan(FROM_SLUG, FROM)).toMatchObject({ rejected: 'invalid-path', details: { code: 'SAME_PATH' } });
    expect(await s.plan(FROM_SLUG, path.join(FROM, 'inner'))).toMatchObject({ rejected: 'invalid-path', details: { code: 'NESTED_PATH' } });
    expect(await s.plan(FROM_SLUG, taken)).toMatchObject({ rejected: 'invalid-path', details: { code: 'DEST_EXISTS' } });
    if (process.platform === 'win32') {
      // Rooted but drive-less: it would resolve against the server's own drive.
      expect(await s.plan(FROM_SLUG, '\\elsewhere')).toMatchObject({ rejected: 'invalid-path', details: { code: 'NOT_ABSOLUTE' } });
    }
    expect(h.tool.planMove).not.toHaveBeenCalled();
  });

  it('lets a case-only rename through to the tool (no Hammoc-side "exists" judgment)', async () => {
    const h = harness();
    const caseOnly = path.join(tmp, 'PROJ');
    h.tool.planMove.mockResolvedValueOnce(plan({ to: caseOnly, caseOnly: true }));
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, caseOnly);
    expect(res.plan?.caseOnly).toBe(true);
  });

  it('refuses a project folder holding Hammoc itself (AC6)', async () => {
    const h = harness();
    h.state.protectedRoots = [path.join(FROM, '.hammoc-data')];
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    expect(res).toMatchObject({ rejected: 'self-protected', details: { path: path.join(FROM, '.hammoc-data') } });
    expect(h.tool.planMove).not.toHaveBeenCalled();
  });

  it('lists every Hammoc blocker with its count (AC7)', async () => {
    const h = harness();
    h.state.activity = { activeTurns: 2, chainItems: 3 };
    h.state.terminals = 1;
    h.state.runners = 1;
    h.state.backupBusy = true;
    h.state.resident = ['s1'];
    h.state.background = 4;
    h.state.freeBytes = 1;
    h.tool.listMoves.mockResolvedValue([summary({ id: 'jx', status: 'undo-incomplete', slug: { from: FROM_SLUG, to: 'elsewhere' } })]);
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    const reasons = res.plan!.blockers.map((b) => [b.reason, b.count ?? b.journalId ?? b.requiredBytes ?? null]);
    expect(reasons).toEqual([
      ['active-turns', 2],
      ['chain-items', 3],
      ['terminals', 1],
      ['runner-instances', 1],
      ['backup-running', null],
      ['unfinished-relocation', 'jx'],
      ['background-tasks', 4],
      ['disk-space', 10],
    ]);
    expect(res.plan!.canApply).toBe(false);
  });

  it('only a recent outside write left → needsConfirmation (AC8)', async () => {
    const h = harness();
    h.tool.planMove.mockResolvedValueOnce(plan({ notes: [{ code: 'RECENT_SESSION_WRITE', level: 'error', provider: 'claude', message: 'written 5s ago' } as PlanNote], blocked: true }));
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    expect(res.plan).toMatchObject({ canApply: true, needsConfirmation: true });
  });

  it('counts the resident engines it will shut down and warns when processes die with them', async () => {
    const h = harness();
    h.state.resident = ['a', 'b'];
    h.state.survival = false;
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    expect(res.plan).toMatchObject({ residentEngines: 2, residentEnginesEndBackgroundWork: true });
  });
});

describe('apply — the pre-response stages (AC9)', () => {
  it('runs the stages in order, answers started, then cleans up and announces (AC14/15)', async () => {
    const h = harness();
    h.state.resident = ['s1'];
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
    const c = h.calls;
    const at = (x: string) => c.indexOf(x);
    expect(at('check:state')).toBeLessThan(at('check:background'));
    expect(at('check:background')).toBeLessThan(at(`lock:${FROM_SLUG}`));
    expect(at(`lock:${FROM_SLUG}`)).toBeLessThan(at('recycle'));
    expect(at('recycle')).toBeLessThan(at('watch:pause'));
    expect(at('watch:pause')).toBeLessThan(at('settle'));
    // re-plan after quiescing, the tool under the ledger lock
    expect(h.tool.planMove).toHaveBeenCalledTimes(1);
    expect(at('settle')).toBeLessThan(at('ledger:lock'));
    expect(at('ledger:lock')).toBeLessThan(at('tool:apply'));
    // cleanup: old runners off, new reloaded, map, caches, ledger ACL — then the window
    expect(c.slice(at('ledger:unlock'))).toEqual([
      'ledger:unlock',
      // RU-09.1.1 v2 #33: the moved baseline folder is the new path's before the window opens —
      // and before the runners reload, whose path lookup reads it (verify83 new-E #75)
      `guarded-owner:${FROM}->${TO}`,
      `runners:unload:${FROM_SLUG}`,
      `runners:unload:${TO_SLUG}`,
      `runners:reload:${TO_SLUG}`,
      'observer',
      `watches:${FROM_SLUG}->${TO_SLUG}`,
      `news:${FROM_SLUG}->${TO_SLUG}`,
      `map:${FROM_SLUG}->${TO_SLUG}`,
      'codex:park',
      `selections:${FROM_SLUG}->${TO_SLUG}`,
      `cache:codex:${TO_SLUG}`,
      // Story 66.2: the old and the new folder's Claude copies, each gone before the next step
      `cache:claude:${FROM_SLUG}`,
      `cache:claude:${FROM_SLUG}:gone`,
      `cache:claude:${TO_SLUG}`,
      `cache:claude:${TO_SLUG}:gone`,
      // SR-C v2 #6: open conversations' in-memory history was parsed under the old slug
      'buffers:drop',
      'ledger:harden',
      `watch:forget:${FROM_SLUG},${PROVISIONAL}`,
      `watch:resume:${TO_SLUG}:true`,
      `unlock:${FROM_SLUG}`,
      `unlock:${PROVISIONAL}`,
      // the tool's own destination slug differs from Hammoc's guess here, so it was quiesced too
      `unlock:${TO_SLUG}`,
      'emit:project:relocated',
    ]);
    expect(relocationGate.isActive()).toBe(false);
    expect(h.events.find((e) => e.event === 'project:relocation-progress')?.data).toMatchObject({ step: 1, total: 1, label: 'move the repository folder' });
    expect(h.events.find((e) => e.event === 'project:relocated')?.data).toMatchObject({ fromSlug: FROM_SLUG, toSlug: TO_SLUG, journalId: 'j1', kind: 'apply' });
  });

  it('holds the window while the tool runs: the project is blocked, a second move refused', async () => {
    const h = harness();
    let release!: () => void;
    h.tool.applyMove.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: FROM_SLUG, to: TO_SLUG }, backupBytes: 10 });
    }));
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(relocationGate.blocksSlug(FROM_SLUG)).toBe(true);
    expect(relocationGate.blocksSlug(TO_SLUG)).toBe(true);
    expect(relocationGate.blocksPath(path.join(FROM, 'src'))).toBe(true);
    const second = await s.apply(FROM_SLUG, { to: path.join(tmp, 'other') });
    expect(second).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'relocation-running' }] } });
    release();
    await s.waitFor(res.relocationId!, 5_000);
    expect(relocationGate.isActive()).toBe(false);
  });

  it('a state blocker refuses before the window is entered', async () => {
    const h = harness();
    h.state.terminals = 2;
    const res = await new ProjectRelocationService(h.deps).apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'terminals', count: 2 }] } });
    expect(h.calls).not.toContain('watch:pause');
    expect(relocationGate.isActive()).toBe(false);
  });

  it('an existing destination refuses before the window — no engine is shut down', async () => {
    const h = harness();
    h.state.resident = ['s1'];
    const taken = path.join(tmp, 'taken-apply');
    fs.mkdirSync(taken, { recursive: true });
    const res = await new ProjectRelocationService(h.deps).apply(FROM_SLUG, { to: taken });
    expect(res).toMatchObject({ started: false, rejected: 'invalid-path', details: { code: 'DEST_EXISTS' } });
    expect(h.calls).not.toContain('recycle');
    expect(relocationGate.isActive()).toBe(false);
  });

  it('background work refuses BEFORE any engine is shut down, and the window is left again', async () => {
    const h = harness();
    h.state.resident = ['s1'];
    h.state.background = 1;
    const res = await new ProjectRelocationService(h.deps).apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ rejected: 'blocked', details: { blockers: [{ reason: 'background-tasks', count: 1 }] } });
    expect(h.calls).not.toContain('recycle');
    // Watches recorded membership-only during the window must be opened even
    // though the refusal came before the pause.
    expect(h.calls.some((c) => c.startsWith(`watch:resume:${FROM_SLUG},`) && c.endsWith(':true'))).toBe(true);
    expect(relocationGate.isActive()).toBe(false);
  });

  it('an engine still generating refuses like a running turn; locks and watchers are unwound', async () => {
    const h = harness();
    h.state.skipped = ['s1'];
    const res = await new ProjectRelocationService(h.deps).apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ rejected: 'blocked', details: { blockers: [{ reason: 'active-turns', count: 1 }] } });
    expect(h.calls).toContain(`unlock:${FROM_SLUG}`);
    expect(h.calls).not.toContain('watch:pause');
    expect(relocationGate.isActive()).toBe(false);
  });

  it('a blocker only the re-plan reveals refuses with watchers resumed and locks released', async () => {
    const h = harness();
    h.state.freeBytes = 0;
    const res = await new ProjectRelocationService(h.deps).apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ rejected: 'blocked', details: { blockers: [{ reason: 'disk-space' }] } });
    expect(h.calls).toContain('watch:pause');
    expect(h.calls.some((c) => c.startsWith('watch:resume:'))).toBe(true);
    expect(h.calls).toContain(`unlock:${FROM_SLUG}`);
    expect(h.tool.applyMove).not.toHaveBeenCalled();
    expect(relocationGate.isActive()).toBe(false);
  });

  it('a recent outside write needs the confirmation; with it the plan is forced', async () => {
    const h = harness();
    const recent = { code: 'RECENT_SESSION_WRITE', level: 'error', provider: 'codex', message: 'x' } as PlanNote;
    h.tool.planMove.mockImplementation(async (o: { force?: boolean }) => plan({ notes: [{ ...recent, level: o.force ? 'warn' : 'error' }], blocked: !o.force }));
    const s = new ProjectRelocationService(h.deps);
    expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'confirmation-required' });
    const ok = await s.apply(FROM_SLUG, { to: TO, confirmRecentWrites: true });
    expect(ok).toMatchObject({ started: true });
    await s.waitFor(ok.relocationId!, 5_000);
    expect(h.tool.planMove).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));
  });
});

describe('failure (AC16) and unfinished moves (AC12)', () => {
  it('a rolled-back failure resyncs both slugs, then resumes watchers, opens the window, announces', async () => {
    const h = harness();
    h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'SOURCE_BUSY', journalId: 'j9', rollbackIncomplete: false }));
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    const run = await s.waitFor(res.relocationId!, 5_000);
    expect(run?.status).toBe('failed');
    const c = h.calls;
    const resume = c.findIndex((x) => x.startsWith(`watch:resume:${FROM_SLUG},`));
    expect(c.indexOf(`runners:reload:${FROM_SLUG}`)).toBeLessThan(resume);
    expect(resume).toBeLessThan(c.indexOf('emit:project:relocation-failed'));
    expect(h.events.at(-1)?.data).toMatchObject({ code: 'SOURCE_BUSY', journalId: 'j9', rollbackIncomplete: false, projectSlug: FROM_SLUG });
    // Story 66.2: both slugs' Claude copies are gone before the open conversations' buffers drop.
    for (const slug of [FROM_SLUG, TO_SLUG]) {
      expect(c.indexOf(`cache:claude:${slug}:gone`)).toBeGreaterThan(-1);
      expect(c.indexOf(`cache:claude:${slug}:gone`)).toBeLessThan(c.indexOf('buffers:drop'));
    }
    expect(relocationGate.isUnfinishedSlug(FROM_SLUG)).toBe(false);
    expect(relocationGate.isActive()).toBe(false);
  });

  it('an incomplete rollback joins the unfinished set before the window opens', async () => {
    const h = harness();
    h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'GIT_FAILED', journalId: 'j9', rollbackIncomplete: true }));
    let markedBeforeExit = false;
    h.deps.resumeWatchers = async () => {
      markedBeforeExit = relocationGate.isUnfinishedSlug(TO_SLUG) && relocationGate.isActive();
    };
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    expect(markedBeforeExit).toBe(true);
    expect(relocationGate.unfinishedJournals()).toEqual([{ journalId: 'j9', fromSlug: FROM_SLUG, toSlug: TO_SLUG }]);
    h.tool.listMoves.mockResolvedValue([summary({ id: 'j9', status: 'rollback-incomplete' })]);
    // A new move of the project is refused until that journal is undone…
    expect(await s.apply(FROM_SLUG, { to: path.join(tmp, 'x') })).toMatchObject({ rejected: 'blocked', details: { blockers: [{ reason: 'unfinished-relocation', journalId: 'j9' }] } });
  });

  it('undo of the unfinished journal itself passes; another unfinished journal on the slug still blocks', async () => {
    const h = harness();
    h.tool.listMoves.mockResolvedValue([summary({ id: 'j9', status: 'rollback-incomplete' })]);
    relocationGate.markUnfinished('j9', FROM_SLUG, TO_SLUG);
    const s = new ProjectRelocationService(h.deps);
    const ok = await s.undo('j9');
    expect(ok).toMatchObject({ started: true });
    await s.waitFor(ok.relocationId!, 5_000);
    expect(relocationGate.hasUnfinished()).toBe(false); // a successful undo drops its own journal

    h.tool.listMoves.mockResolvedValue([summary({ id: 'j9', status: 'rollback-incomplete' }), summary({ id: 'j8', status: 'undo-incomplete', slug: { from: TO_SLUG, to: 'zzz' } })]);
    expect(await s.undo('j9')).toMatchObject({ rejected: 'blocked', details: { blockers: [{ reason: 'unfinished-relocation', journalId: 'j8' }] } });
  });

  it('a partial undo is a failure with rollbackIncomplete and keeps the journal unfinished', async () => {
    const h = harness();
    h.tool.undoMove.mockResolvedValueOnce({ journalId: 'j1', from: TO, to: FROM, status: 'undo-incomplete', slug: { from: TO_SLUG, to: FROM_SLUG }, failures: [{ code: 'BOTH_PATHS_EXIST', message: 'both exist' }], notes: [] });
    const s = new ProjectRelocationService(h.deps);
    const res = await s.undo('j1');
    const run = await s.waitFor(res.relocationId!, 5_000);
    expect(run?.status).toBe('failed');
    expect(run?.failure).toMatchObject({ kind: 'undo', code: 'BOTH_PATHS_EXIST', rollbackIncomplete: true, journalId: 'j1' });
    expect(relocationGate.unfinishedFor(TO_SLUG)).toEqual(['j1']);
  });

  it('an undo refused by the tool before any step is not "incomplete" — no retry, no deferral', async () => {
    const h = harness();
    h.tool.undoMove.mockRejectedValueOnce(Object.assign(new Error('backup deleted meanwhile'), { code: 'NOT_UNDOABLE', journalId: 'j1' }));
    const s = new ProjectRelocationService(h.deps);
    const res = await s.undo('j1');
    const run = await s.waitFor(res.relocationId!, 5_000);
    expect(run?.failure).toMatchObject({ kind: 'undo', code: 'NOT_UNDOABLE', rollbackIncomplete: false });
    expect(relocationGate.unfinishedFor(TO_SLUG)).toEqual([]);
  });

  it('undo refuses an unknown or finished journal', async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    expect(await s.undo('nope')).toMatchObject({ rejected: 'not-found' });
    h.tool.listMoves.mockResolvedValueOnce([summary({ undoable: false, status: 'rolled-back' })]);
    expect(await s.undo('j1')).toMatchObject({ rejected: 'not-undoable' });
  });

  it('boot detection fills the set; refresh drops journals finished elsewhere; detection failures are swallowed', async () => {
    const h = harness();
    h.tool.listMoves.mockResolvedValue([summary({ id: 'a', status: 'in-progress', interrupted: true }), summary({ id: 'b' })]);
    const s = new ProjectRelocationService(h.deps);
    await s.detectUnfinishedOnBoot();
    expect(relocationGate.unfinishedJournals().map((j) => j.journalId)).toEqual(['a']);
    h.tool.listMoves.mockResolvedValue([summary({ id: 'a', status: 'rolled-back', undoable: false })]);
    await s.refreshUnfinished();
    expect(relocationGate.hasUnfinished()).toBe(false);

    h.deps.loadTool = async () => {
      throw new Error('bundle missing');
    };
    await expect(s.detectUnfinishedOnBoot()).resolves.toBeUndefined();
  });
});

describe('RU-09.1.1 v2 #55 — the unfinished set follows the journals', () => {
  const IN_SLUG = 'in-slug';
  const IN_TO_SLUG = 'in-to-slug';

  it("a move the tool's command line left unfinished while Hammoc runs blocks the next move and defers both slugs at once; its CLI undo releases them", async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    const fresh = () => {
      relocationGate.resetForTests();
      relocationGate.setUnfinishedRefresher(() => s.refreshUnfinished());
    };
    fresh();
    await s.detectUnfinishedOnBoot();
    expect(relocationGate.hasUnfinished()).toBe(false);
    // The tool's undo, run from its command line after the boot, stopped half-way.
    h.tool.listMoves.mockResolvedValue([summary({ id: 'cli', status: 'undo-incomplete' })]);
    expect((await s.plan(FROM_SLUG, TO)).plan?.blockers).toContainEqual({ reason: 'unfinished-relocation', journalId: 'cli' });
    fresh();
    expect(await s.apply(FROM_SLUG, { to: path.join(tmp, 'x') })).toMatchObject({ rejected: 'blocked', details: { blockers: [{ reason: 'unfinished-relocation', journalId: 'cli' }] } });
    fresh();
    // The schedule tick's read, with nothing recorded before it.
    await relocationGate.refreshUnfinished();
    expect([relocationGate.isUnfinishedSlug(FROM_SLUG), relocationGate.isUnfinishedSlug(TO_SLUG)]).toEqual([true, true]);
    // The tool's undo run again from its command line, to the end.
    h.tool.listMoves.mockResolvedValue([summary({ id: 'cli', status: 'rolled-back', undoable: false })]);
    await relocationGate.refreshUnfinished();
    expect(relocationGate.hasUnfinished()).toBe(false);
  });

  it("a journal read during which a run of Hammoc's own marked a move is dropped — the run has the last word", async () => {
    const h = harness();
    h.tool.listMoves.mockImplementation(async () => {
      relocationGate.markUnfinished('j9', FROM_SLUG, TO_SLUG);
      return [summary()];
    });
    await new ProjectRelocationService(h.deps).refreshUnfinished();
    expect(relocationGate.unfinishedFor(FROM_SLUG)).toEqual(['j9']);
  });

  it('new-inside: an unfinished move read from its journal holds the slugs of the projects inside it it took along', async () => {
    const journal = path.join(tmp, '.agent-repo-move', 'journal', 'n55', 'journal.json');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, JSON.stringify({
      status: 'undo-incomplete',
      meta: { from: FROM, to: TO, slug: { from: FROM_SLUG, to: TO_SLUG }, mapping: { slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: IN_SLUG, to: IN_TO_SLUG }] } },
      entries: [],
    }));
    try {
      const h = harness();
      h.tool.listMoves.mockResolvedValue([summary({ id: 'n55', status: 'undo-incomplete' })]);
      const s = new ProjectRelocationService(h.deps);
      await s.detectUnfinishedOnBoot();
      expect([relocationGate.isUnfinishedSlug(IN_SLUG), relocationGate.isUnfinishedSlug(IN_TO_SLUG)]).toEqual([true, true]);
      // A move of the inner project alone is refused over it.
      expect(s.stateBlockers([IN_SLUG])).toContainEqual({ reason: 'unfinished-relocation', journalId: 'n55' });
    } finally {
      fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    }
  });

  it("new-inside: an incomplete rollback of Hammoc's own move holds the inner projects' slugs before the window opens", async () => {
    const h = harness();
    h.state.nested = [{ projectSlug: IN_SLUG, projectPath: path.join(FROM, 'in') }];
    h.tool.planMove.mockImplementation(async () => plan({ mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: IN_SLUG, to: IN_TO_SLUG }] } }));
    h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'GIT_FAILED', journalId: 'j9', rollbackIncomplete: true }));
    let heldBeforeExit = false;
    h.deps.resumeWatchers = async () => {
      heldBeforeExit = relocationGate.isActive() && relocationGate.isUnfinishedSlug(IN_SLUG) && relocationGate.isUnfinishedSlug(IN_TO_SLUG);
    };
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    expect(heldBeforeExit).toBe(true);
    expect(relocationGate.unfinishedFor(IN_SLUG)).toEqual(['j9']);
  });
});

describe('journal views (AC19/AC20)', () => {
  it('lists unfinished moves and the last finished move of a project', async () => {
    const h = harness();
    h.tool.listMoves.mockResolvedValue([
      summary({ id: 'new', status: 'undo-incomplete' }),
      summary({ id: 'last' }),
      summary({ id: 'older' }),
    ]);
    const s = new ProjectRelocationService(h.deps);
    expect((await s.list({ state: 'unfinished' })).map((r) => r.journalId)).toEqual(['new']);
    expect((await s.list({ projectSlug: TO_SLUG })).map((r) => r.journalId)).toEqual(['last']);
    expect(await s.list({ projectSlug: 'unknown' })).toEqual([]);
  });

  it('forgets a backup; maps tool refusals', async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    expect(await s.forgetBackup('j1')).toEqual({ journalId: 'j1', freedBytes: 10 });
    h.tool.forgetMove.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NOT_FINISHED' }));
    expect(await s.forgetBackup('j1')).toMatchObject({ rejected: 'not-undoable' });
    h.tool.forgetMove.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'JOURNAL_NOT_FOUND' }));
    expect(await s.forgetBackup('j1')).toMatchObject({ rejected: 'not-found' });
  });

  /** The production ledger lock's shape: one holder at a time, in call order. */
  function serializeLedger(h: Harness): void {
    let tail: Promise<unknown> = Promise.resolve();
    h.deps.withLedgerLock = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = tail.then(fn, fn);
      tail = next.catch(() => {});
      return next;
    };
  }

  it('verify34 new-B a backup delete waiting for the lock is refused when an undo of the move registered meanwhile', async () => {
    const h = harness();
    serializeLedger(h);
    let release!: () => void;
    // Something else (a schedule write) holds the lock when the delete arrives.
    const held = h.deps.withLedgerLock(() => new Promise<void>((resolve) => (release = resolve)));
    const s = new ProjectRelocationService(h.deps);
    const forget = s.forgetBackup('j1');
    const undo = await s.undo('j1');
    expect(undo).toMatchObject({ started: true });
    release();
    await held;
    expect(await forget).toMatchObject({ rejected: 'blocked', details: { blockers: [{ reason: 'relocation-running' }] } });
    expect((await s.waitFor(undo.relocationId!, 5_000))?.status).toBe('succeeded');
    expect(h.tool.forgetMove).not.toHaveBeenCalled();
    expect(h.tool.undoMove).toHaveBeenCalledTimes(1);
  });

  it('verify34 new-B an undo sent while a backup delete is inside the tool waits for it, then reads the forget', async () => {
    const h = harness();
    serializeLedger(h);
    const order: string[] = [];
    let finish!: () => void;
    h.tool.forgetMove.mockImplementationOnce(() => {
      order.push('forget:start');
      return new Promise((resolve) => {
        finish = () => {
          order.push('forget:end');
          resolve({ journalId: 'j1', freedBytes: 10 });
        };
      });
    });
    h.tool.undoMove.mockImplementationOnce(async () => {
      order.push('undo');
      throw Object.assign(new Error('the backup of j1 was deleted'), { code: 'NOT_UNDOABLE' });
    });
    const s = new ProjectRelocationService(h.deps);
    const forget = s.forgetBackup('j1');
    await vi.waitFor(() => expect(h.tool.forgetMove).toHaveBeenCalled());
    const undo = await s.undo('j1');
    expect(undo).toMatchObject({ started: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.tool.undoMove).not.toHaveBeenCalled();
    finish();
    expect(await forget).toEqual({ journalId: 'j1', freedBytes: 10 });
    const run = await s.waitFor(undo.relocationId!, 5_000);
    expect(order).toEqual(['forget:start', 'forget:end', 'undo']);
    expect(run).toMatchObject({ status: 'failed', failure: { code: 'NOT_UNDOABLE', rollbackIncomplete: false } });
  });
});

describe('RU-09.1.1 v2 findings', () => {
  it("#2 blocks on a guarded-baseline conflict (another project's accepted values would be inherited)", () => {
    const r = sortNotes([{ code: 'HAMMOC_GUARDED_DIR_CONFLICT', level: 'warn', provider: 'hammoc', message: 'guarded conflict' } as PlanNote]);
    expect(r.blockers.map((b) => b.code)).toEqual(['HAMMOC_GUARDED_DIR_CONFLICT']);
    expect(r.notes).toEqual([]);
  });

  it("RU-10.1.2 v2 verify4 new-A blocks on a local-backup conflict (another project's turned-off local hooks would be inherited)", () => {
    const r = sortNotes([{ code: 'HAMMOC_LOCAL_DISABLED_CONFLICT', level: 'warn', provider: 'hammoc', message: 'local backup conflict' } as PlanNote]);
    expect(r.blockers.map((b) => b.code)).toEqual(['HAMMOC_LOCAL_DISABLED_CONFLICT']);
    expect(r.notes).toEqual([]);
  });

  const SUB = path.join(FROM, 'sub');
  const SUB_SLUG = 'sub-slug';
  const SUB_TO_SLUG = 'sub-to-slug';

  it('verify20 new-A settles the moving projects\' slug records before the tool plans — preview and apply', async () => {
    const h = harness();
    h.state.nested = [{ projectSlug: SUB_SLUG, projectPath: SUB }];
    const planned = h.tool.planMove.getMockImplementation()!;
    h.tool.planMove.mockImplementation(async (...args: Parameters<typeof planned>) => {
      h.calls.push('tool:plan');
      return planned(...args);
    });
    const s = new ProjectRelocationService(h.deps);
    await s.plan(FROM_SLUG, TO);
    expect(h.calls.indexOf(`records:settle:${FROM},${SUB}`)).toBeGreaterThanOrEqual(0);
    expect(h.calls.indexOf(`records:settle:${FROM},${SUB}`)).toBeLessThan(h.calls.indexOf('tool:plan'));

    h.calls.length = 0;
    h.state.nested = [];
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    // Before the window (the first state check enters it) — inside it the paths are not settled.
    expect(h.calls.indexOf(`records:settle:${FROM}`)).toBeGreaterThanOrEqual(0);
    expect(h.calls.indexOf(`records:settle:${FROM}`)).toBeLessThan(h.calls.indexOf('check:state'));
    expect(h.calls.indexOf('check:state')).toBeLessThan(h.calls.indexOf('tool:plan'));
  });

  it('verify21 new-A sets aside what an earlier project left at each destination before the tool moves — apply and undo', async () => {
    const h = harness();
    h.state.nested = [{ projectSlug: SUB_SLUG, projectPath: SUB }];
    const applied = h.tool.applyMove.getMockImplementation()!;
    h.tool.applyMove.mockImplementation(async (...args: Parameters<typeof applied>) => {
      h.calls.push('tool:apply');
      return applied(...args);
    });
    const undone = h.tool.undoMove.getMockImplementation()!;
    h.tool.undoMove.mockImplementation(async (...args: Parameters<typeof undone>) => {
      h.calls.push('tool:undo');
      return undone(...args);
    });
    const s = new ProjectRelocationService(h.deps);
    const subTo = path.join(TO, path.relative(FROM, SUB));

    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    const arrivals = `records:arrivals:${FROM}->${TO},${SUB}->${subTo}`;
    expect(h.calls.indexOf(arrivals)).toBeGreaterThan(h.calls.indexOf(`records:settle:${FROM},${SUB}`));
    expect(h.calls.indexOf(arrivals)).toBeLessThan(h.calls.indexOf('check:state'));
    expect(h.calls.indexOf(arrivals)).toBeLessThan(h.calls.indexOf('tool:apply'));

    h.calls.length = 0;
    h.state.nested = [];
    const undo = await s.undo('j1');
    await s.waitFor(undo.relocationId!, 5_000);
    expect(h.calls.indexOf(`records:arrivals:${TO}->${FROM}`)).toBeGreaterThanOrEqual(0);
    expect(h.calls.indexOf(`records:arrivals:${TO}->${FROM}`)).toBeLessThan(h.calls.indexOf('tool:undo'));
  });

  it('#34 the preview sets aside what an earlier project left at each destination before the tool plans', async () => {
    const h = harness();
    h.state.nested = [{ projectSlug: SUB_SLUG, projectPath: SUB }];
    const planned = h.tool.planMove.getMockImplementation()!;
    h.tool.planMove.mockImplementation(async (...args: Parameters<typeof planned>) => {
      h.calls.push('tool:plan');
      return planned(...args);
    });
    const s = new ProjectRelocationService(h.deps);
    await s.plan(FROM_SLUG, TO);
    const arrivals = `records:arrivals:${FROM}->${TO},${SUB}->${path.join(TO, path.relative(FROM, SUB))}`;
    expect(h.calls.indexOf(arrivals)).toBeGreaterThan(h.calls.indexOf(`records:settle:${FROM},${SUB}`));
    expect(h.calls.indexOf(arrivals)).toBeLessThan(h.calls.indexOf('tool:plan'));
  });

  it('#34 new-A an undo refuses, before anything moves, on a record still in the way at the origin', async () => {
    const h = harness();
    const stays = { reason: 'tool-blocked' as const, code: 'HAMMOC_GUARDED_DIR_CONFLICT', message: 'guarded\\to already exists' };
    h.deps.setAsideArrivals = async () => [stays];
    const s = new ProjectRelocationService(h.deps);
    expect(await s.undo('j1')).toEqual({ started: false, rejected: 'blocked', details: { blockers: [stays] } });
    expect(h.tool.undoMove).not.toHaveBeenCalled();
    expect(relocationGate.blocksPath(FROM)).toBe(false);
  });

  // The folder's step as the tool reckons it (agent-repo-move 0.5.7 `undoFolderStep`, RU-09.1.1 v2 #53).
  it('#34 new-A an undo refuses when the origin is taken by another folder while the moved one is still away', async () => {
    const h = harness();
    h.tool.undoFolderStep.mockResolvedValueOnce({ from: TO, to: FROM, problem: { code: 'BOTH_PATHS_EXIST', type: 'move', path: FROM, message: `both ${FROM} and ${TO} exist` } });
    const s = new ProjectRelocationService(h.deps);
    expect(await s.undo('j1')).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'tool-blocked', code: 'BOTH_PATHS_EXIST' }] } });
    expect(h.tool.undoMove).not.toHaveBeenCalled();
    expect(h.calls.some((c) => c.startsWith('records:arrivals:'))).toBe(false);
  });

  it('#53 an undo refuses, before anything moves, when the tool finds the moved folder nowhere', async () => {
    const h = harness();
    h.tool.undoFolderStep.mockResolvedValueOnce({ from: null, to: FROM, problem: { code: 'MOVED_FOLDER_MISSING', type: 'move', path: TO, message: `The folder this move put at ${TO} is not there` } });
    const s = new ProjectRelocationService(h.deps);
    expect(await s.undo('j1')).toMatchObject({ started: false, rejected: 'blocked', details: { blockers: [{ reason: 'tool-blocked', code: 'MOVED_FOLDER_MISSING' }] } });
    expect(h.tool.undoFolderStep).toHaveBeenCalledWith({ home: tmp, id: 'j1' });
    expect(h.tool.undoMove).not.toHaveBeenCalled();
    expect(h.calls.some((c) => c.startsWith('records:arrivals:'))).toBe(false);
    expect(relocationGate.blocksPath(FROM)).toBe(false);
  });

  it('#3 a registered project inside the moving folder blocks with its own activity', async () => {
    const h = harness();
    h.state.nested = [{ projectSlug: SUB_SLUG, projectPath: SUB }];
    h.deps.activity = (slug) => (slug === SUB_SLUG ? { activeTurns: 1, chainItems: 0 } : { activeTurns: 0, chainItems: 0 });
    h.deps.terminals = (slug) => (slug === SUB_SLUG ? 1 : 0);
    const s = new ProjectRelocationService(h.deps);
    expect((await s.plan(FROM_SLUG, TO)).plan?.blockers).toEqual(expect.arrayContaining([{ reason: 'active-turns', count: 1 }, { reason: 'terminals', count: 1 }]));
    expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ rejected: 'blocked' });
  });

  it('#3 a nested project is inside the window while moving and its state follows it afterwards', async () => {
    const h = harness();
    h.state.nested = [{ projectSlug: SUB_SLUG, projectPath: SUB }];
    h.tool.planMove.mockImplementation(async () => plan({ mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: SUB_SLUG, to: SUB_TO_SLUG }] } }));
    let nestedBlocked = false;
    const apply = h.tool.applyMove.getMockImplementation()!;
    h.tool.applyMove.mockImplementation(async (...args: Parameters<typeof apply>) => {
      nestedBlocked = relocationGate.blocksSlug(SUB_SLUG) && relocationGate.blocksSlug(SUB_TO_SLUG);
      return apply(...args);
    });
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    expect(nestedBlocked).toBe(true);
    expect(h.calls).toEqual(expect.arrayContaining([
      `lock:${SUB_SLUG}`,
      `runners:unload:${SUB_SLUG}`,
      `runners:reload:${SUB_TO_SLUG}`,
      `map:${SUB_SLUG}->${SUB_TO_SLUG}`,
      `news:${SUB_SLUG}->${SUB_TO_SLUG}`,
      `guarded-owner:${SUB}->${path.join(TO, 'sub')}`,
      `selections:${SUB_SLUG}->${SUB_TO_SLUG}`,
      `watches:${SUB_SLUG}->${SUB_TO_SLUG}`,
    ]));
    expect(h.calls.find((c) => c.startsWith('watch:resume:'))).toBe(`watch:resume:${TO_SLUG},${SUB_TO_SLUG}:true`);
    // SR-C v2 #7: screens on the nested project follow it — the announcement names it.
    expect(h.events.find((e) => e.event === 'project:relocated')?.data).toMatchObject({
      fromSlug: FROM_SLUG,
      nested: [{ fromSlug: SUB_SLUG, toSlug: SUB_TO_SLUG, fromPath: SUB }],
    });
  });

  it('#14 another spelling of a folder holding a protected root (junction / symbolic link) is refused', async () => {
    const real = path.join(tmp, 'real-home');
    const alias = path.join(tmp, 'alias-home');
    fs.mkdirSync(path.join(real, 'hammoc-data'), { recursive: true });
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const h = harness();
    h.state.protectedRoots = [path.join(real, 'hammoc-data')];
    h.deps.resolveProjectPath = async () => alias;
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    expect(res).toMatchObject({ rejected: 'self-protected', details: { path: path.join(real, 'hammoc-data') } });
    expect(h.tool.planMove).not.toHaveBeenCalled();
    fs.rmSync(alias, { recursive: false, force: true });
  });

  it('#14 a Windows 8.3 short spelling is the same folder', async () => {
    const realTmp = fs.realpathSync.native(os.tmpdir());
    if (realTmp === os.tmpdir()) return; // no short spelling on this machine
    const h = harness();
    // FROM is spelled short (it sits under os.tmpdir()); the protected root long.
    h.state.protectedRoots = [path.join(realTmp, path.relative(os.tmpdir(), FROM), 'inside')];
    fs.mkdirSync(path.join(FROM, 'inside'), { recursive: true });
    const res = await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO);
    expect(res).toMatchObject({ rejected: 'self-protected' });
  });

  it('#15 refuses a destination inside an owned root, and a project that lives inside one', async () => {
    const owned = path.join(tmp, 'owned-root');
    fs.mkdirSync(owned, { recursive: true });
    const h = harness();
    h.state.ownedRoots = [owned];
    const s = new ProjectRelocationService(h.deps);
    expect(await s.plan(FROM_SLUG, path.join(owned, 'p'))).toMatchObject({ rejected: 'self-protected', details: { path: owned } });
    expect(await s.apply(FROM_SLUG, { to: path.join(owned, 'p') })).toMatchObject({ rejected: 'self-protected' });
    h.state.ownedRoots = [tmp];
    expect(await s.plan(FROM_SLUG, TO)).toMatchObject({ rejected: 'self-protected', details: { path: tmp } });
    expect(h.tool.planMove).not.toHaveBeenCalled();
  });

  it('#21 waits for writes that passed the HTTP guard before taking the locks', async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    expect(h.calls.indexOf('settle:requests')).toBeGreaterThan(-1);
    expect(h.calls.indexOf('settle:requests')).toBeLessThan(h.calls.indexOf(`lock:${FROM_SLUG}`));
  });

  it('#24 after a failed move, a Codex session recorded only in the destination index stays there', async () => {
    const projects = path.join(tmp, '.claude', 'projects');
    fs.mkdirSync(path.join(projects, TO_SLUG), { recursive: true });
    fs.mkdirSync(path.join(projects, FROM_SLUG), { recursive: true });
    fs.writeFileSync(path.join(projects, TO_SLUG, 'sessions-index.json'), JSON.stringify({ entries: [{ sessionId: 'codex-1' }] }));
    const h = harness();
    let placed: string | undefined;
    h.deps.relocateSessionMap = (_a, _b, placeOf) => {
      placed = placeOf?.('codex-1');
    };
    h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'GIT_FAILED', journalId: 'j7', rollbackIncomplete: true }));
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    expect(placed).toBe(TO_SLUG);
    fs.rmSync(path.join(projects, TO_SLUG), { recursive: true, force: true });
    fs.rmSync(path.join(projects, FROM_SLUG), { recursive: true, force: true });
  });
});

// RU-09.1.1 v2 verify40 #37: what Hammoc writes itself is not an outside agent's recent write.
describe('verify40 #37 — the engines a move closes write their transcripts as they go', () => {
  const folder = path.join(tmp, '.claude', 'projects', FROM_SLUG);
  const transcript = (name: string) => path.join(folder, name);
  const old = new Date(Date.now() - 3_600_000);

  /** The fake tool's recent-write check, on the real files: one note per folder, as the tool's. */
  function judgingTool(h: Harness, files: Array<{ provider: 'claude' | 'codex'; file: string }>): void {
    h.tool.planMove.mockImplementation(async (o: { force?: boolean }) => {
      const recent = files.filter((f) => Date.now() - fs.statSync(f.file).mtimeMs < 120_000);
      const notes = recent.map((f) => ({ code: 'RECENT_SESSION_WRITE', level: o.force ? 'warn' : 'error', provider: f.provider, message: 'written 0s ago', path: f.file }) as PlanNote);
      const firstPerFolder = notes.filter((n, i) => n.provider === 'codex' || notes.findIndex((m) => m.provider === 'claude' && path.dirname(m.path!) === path.dirname(n.path!)) === i);
      return plan({ notes: firstPerFolder, blocked: firstPerFolder.some((n) => n.level === 'error') });
    });
  }

  /** The quiesce closes session `id`'s engine; it writes its last line as it goes. */
  function closingWrites(h: Harness, files: string[], id: string): void {
    h.deps.recycleEngines = async () => {
      for (const f of files) fs.appendFileSync(f, '{"type":"cost-state"}\n');
      return { recycled: [id], skipped: [] };
    };
  }

  beforeEach(() => {
    fs.mkdirSync(folder, { recursive: true });
    for (const name of ['s-a.jsonl', 'other.jsonl']) {
      fs.writeFileSync(transcript(name), lineAt(old.getTime())); // the conversation, an hour ago
      fs.utimesSync(transcript(name), old, old);
    }
  });
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('a resident engine closed by the move writes its transcript — the move starts without asking', async () => {
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('other.jsonl') }, { provider: 'claude', file: transcript('s-a.jsonl') }]);
    closingWrites(h, [transcript('s-a.jsonl')], 's-a');
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
    expect(h.tool.applyMove).toHaveBeenCalledTimes(1);
  });

  it('a Codex engine the same — its rollout is named by its thread', async () => {
    const rollout = transcript('rollout-2026-11-07T00-00-00-s-a.jsonl');
    fs.writeFileSync(rollout, lineAt(old.getTime()));
    fs.utimesSync(rollout, old, old);
    const h = harness();
    judgingTool(h, [{ provider: 'codex', file: rollout }]);
    closingWrites(h, [rollout], 's-a');
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
  });

  it('an outside write in the same folder — behind the one the tool names — still needs the confirmation', async () => {
    const h = harness();
    // The tool names the closed engine's transcript first; the other one is the outside write.
    judgingTool(h, [{ provider: 'claude', file: transcript('s-a.jsonl') }, { provider: 'claude', file: transcript('other.jsonl') }]);
    closingWrites(h, [transcript('s-a.jsonl'), transcript('other.jsonl')], 's-a');
    const s = new ProjectRelocationService(h.deps);
    expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'confirmation-required' });
    expect(h.tool.applyMove).not.toHaveBeenCalled();
  });

  it('a session written before the move closed it is not the close\'s write — the confirmation stays', async () => {
    fs.appendFileSync(transcript('s-a.jsonl'), '{"type":"assistant"}\n');
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-a.jsonl') }]);
    h.deps.now = () => Date.now() + 5_000; // the quiesce comes after that write
    h.deps.recycleEngines = async () => ({ recycled: ['s-a'], skipped: [] });
    const s = new ProjectRelocationService(h.deps);
    expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'confirmation-required' });
  });

  // RU-09.1.1 v2 #52: the close owns its own lines, not the conversation under them.
  it('#52: a terminal resume of the session before the move closed its engine — the move without a preview asks', async () => {
    const resumedAt = Date.now() - 10_000;
    fs.appendFileSync(transcript('s-a.jsonl'), lineAt(resumedAt, 'user'));
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-a.jsonl') }]);
    closingWrites(h, [transcript('s-a.jsonl')], 's-a');
    const asked: number[] = [];
    h.deps.hammocWroteTranscript = (_id, at) => {
      asked.push(at);
      return false; // written after the turn Hammoc ran ended
    };
    const s = new ProjectRelocationService(h.deps);
    expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'confirmation-required' });
    expect(h.tool.applyMove).not.toHaveBeenCalled();
    // What was judged is the resume's line, not the close's write over it.
    expect(asked).toContain(resumedAt);
  });

  it('#52: a Hammoc turn under the close\'s lines — the move starts without asking', async () => {
    const turnAt = Date.now() - 10_000;
    fs.appendFileSync(transcript('s-a.jsonl'), lineAt(turnAt));
    fs.utimesSync(transcript('s-a.jsonl'), new Date(turnAt), new Date(turnAt)); // the turn's last write
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-a.jsonl') }]);
    closingWrites(h, [transcript('s-a.jsonl')], 's-a');
    h.deps.hammocWroteTranscript = (id, at) => id === 's-a' && at <= turnAt + 1_000; // up to the turn's end
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
  });
});

// RU-09.1.1 v2 verify47 #39: the conversation turns Hammoc ran are its own writes too.
describe('verify47 #39 — the turns Hammoc ran write their transcripts', () => {
  const folder = path.join(tmp, '.claude', 'projects', FROM_SLUG);
  const transcript = (name: string) => path.join(folder, name);

  /** The fake tool's recent-write check on the real files, planning the path it is asked for. */
  function judgingTool(h: Harness, files: Array<{ provider: 'claude' | 'codex'; file: string }>): void {
    h.tool.planMove.mockImplementation(async (o: { from: string; to: string; force?: boolean }) => {
      const recent = files.filter((f) => Date.now() - fs.statSync(f.file).mtimeMs < 120_000);
      const notes = recent.map((f) => ({ code: 'RECENT_SESSION_WRITE', level: o.force ? 'warn' : 'error', provider: f.provider, message: 'written 0s ago', path: f.file }) as PlanNote);
      return plan({ from: o.from, to: o.to, notes, blocked: notes.some((n) => n.level === 'error') });
    });
  }

  beforeEach(() => fs.mkdirSync(folder, { recursive: true }));
  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('a Claude conversation Hammoc just ran — the preview does not ask', async () => {
    fs.writeFileSync(transcript('s-h.jsonl'), '{"type":"assistant"}\n');
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-h.jsonl') }]);
    const asked: Array<[string, string | undefined]> = [];
    h.deps.hammocWroteTranscript = (id, _mtime, slug) => {
      asked.push([id, slug]);
      return id === 's-h';
    };
    const s = new ProjectRelocationService(h.deps);
    const preview = (await s.plan(FROM_SLUG, TO)).plan;
    expect(preview).toMatchObject({ needsConfirmation: false, canApply: true });
    expect(asked).toEqual([['s-h', FROM_SLUG]]);
    // #44: no line warning of an agent outside Hammoc either.
    expect(preview?.notes.map((n) => n.code)).not.toContain('RECENT_SESSION_WRITE');
  });

  it('a Codex conversation the same — its rollout names its thread', async () => {
    const rollout = transcript('rollout-2026-11-07T00-00-00-thread-1.jsonl');
    fs.writeFileSync(rollout, '{}\n');
    const h = harness();
    judgingTool(h, [{ provider: 'codex', file: rollout }]);
    const asked: Array<[string, string | undefined]> = [];
    h.deps.hammocWroteTranscript = (id, _mtime, slug) => {
      asked.push([id, slug]);
      return id === 'thread-1';
    };
    const s = new ProjectRelocationService(h.deps);
    const preview = (await s.plan(FROM_SLUG, TO)).plan;
    expect(preview).toMatchObject({ needsConfirmation: false });
    expect(preview?.notes.map((n) => n.code)).not.toContain('RECENT_SESSION_WRITE');
    expect(asked).toEqual([['thread-1', undefined]]);
    // A move without the confirmation starts too (MCP's included — the same service).
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
  });

  it('the same session written later outside Hammoc (a terminal resume) — the preview asks', async () => {
    fs.writeFileSync(transcript('s-h.jsonl'), '{"type":"assistant"}\n');
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-h.jsonl') }]);
    h.deps.hammocWroteTranscript = () => false;
    const s = new ProjectRelocationService(h.deps);
    const preview = (await s.plan(FROM_SLUG, TO)).plan;
    expect(preview).toMatchObject({ needsConfirmation: true });
    expect(preview?.notes.map((n) => n.code)).toContain('RECENT_SESSION_WRITE');
    expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'confirmation-required' });
  });

  it('#44: one outside write among Hammoc\'s keeps the note and the confirmation', async () => {
    fs.writeFileSync(transcript('s-h.jsonl'), '{"type":"assistant"}\n');
    fs.writeFileSync(transcript('s-out.jsonl'), '{"type":"assistant"}\n');
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-h.jsonl') }]);
    h.deps.hammocWroteTranscript = (id) => id === 's-h';
    const preview = (await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO)).plan;
    expect(preview).toMatchObject({ needsConfirmation: true });
    expect(preview?.notes.map((n) => n.code)).toContain('RECENT_SESSION_WRITE');
  });

  it('#44: a person\'s own confirmation keeps the tool\'s plan as it is', async () => {
    fs.writeFileSync(transcript('s-h.jsonl'), '{"type":"assistant"}\n');
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-h.jsonl') }]);
    h.deps.hammocWroteTranscript = () => false;
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO, confirmRecentWrites: true });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
    const applied = h.tool.applyMove.mock.calls[0][0] as MovePlan;
    expect(applied.notes.map((n) => n.code)).toContain('RECENT_SESSION_WRITE');
  });

  it('a project inside the one just moved — the move\'s rewrites of its transcripts are Hammoc\'s', async () => {
    const h = harness();
    const inner = path.join(TO, 'inner');
    const innerFolder = path.join(tmp, '.claude', 'projects', 'inner-slug');
    fs.mkdirSync(innerFolder, { recursive: true });
    const innerTranscript = path.join(innerFolder, 's-i.jsonl');
    fs.writeFileSync(innerTranscript, '{}\n');
    fs.utimesSync(innerTranscript, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    judgingTool(h, [{ provider: 'claude', file: innerTranscript }]);
    // The outer move rewrites the inner project's transcript as it carries it.
    h.tool.applyMove.mockImplementationOnce(async () => {
      fs.appendFileSync(innerTranscript, '{"cwd":"moved"}\n');
      // Inside the run's span (the file clock is coarser than Date.now on Windows).
      const at = new Date(Date.now());
      fs.utimesSync(innerTranscript, at, at);
      return { journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: FROM_SLUG, to: TO_SLUG }, backupBytes: 10 };
    });
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO, confirmRecentWrites: true });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);

    h.deps.canonicalSlug = async (slug) => (slug === 'inner-slug' ? slug : null);
    h.deps.resolveProjectPath = async () => inner;
    expect((await s.plan('inner-slug', path.join(tmp, 'moved', 'inner2'))).plan).toMatchObject({ needsConfirmation: false });
    fs.rmSync(innerFolder, { recursive: true, force: true });
  });

  it('#43 a project inside the one just moved, read through a link — the move\'s rewrites are Hammoc\'s all the same', async () => {
    const via = path.join(tmp, 'moved-link');
    fs.symlinkSync(fs.realpathSync.native(path.dirname(TO)), via, 'junction');
    const h = harness();
    const innerFolder = path.join(tmp, '.claude', 'projects', 'inner-slug');
    fs.mkdirSync(innerFolder, { recursive: true });
    const innerTranscript = path.join(innerFolder, 's-l.jsonl');
    fs.writeFileSync(innerTranscript, '{}\n');
    fs.utimesSync(innerTranscript, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    judgingTool(h, [{ provider: 'claude', file: innerTranscript }]);
    h.tool.applyMove.mockImplementationOnce(async () => {
      const at = new Date(Date.now());
      fs.appendFileSync(innerTranscript, '{"cwd":"moved"}\n');
      fs.utimesSync(innerTranscript, at, at);
      return { journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: FROM_SLUG, to: TO_SLUG }, backupBytes: 10 };
    });
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO, confirmRecentWrites: true });
    await s.waitFor(res.relocationId!, 5_000);

    h.deps.canonicalSlug = async (slug) => (slug === 'inner-slug' ? slug : null);
    h.deps.resolveProjectPath = async () => path.join(via, path.basename(TO), 'inner');
    try {
      expect((await s.plan('inner-slug', path.join(tmp, 'moved', 'inner3'))).plan).toMatchObject({ needsConfirmation: false });
    } finally {
      fs.rmSync(via, { force: true, recursive: false });
      fs.rmSync(innerFolder, { recursive: true, force: true });
    }
  });

  it('the old long name joins the engine\'s right after a Hammoc conversation — not held for two minutes', async () => {
    fs.writeFileSync(transcript('s-h.jsonl'), '{"type":"assistant"}\n');
    const h = harness();
    judgingTool(h, [{ provider: 'claude', file: transcript('s-h.jsonl') }]);
    h.deps.hammocWroteTranscript = (id) => id === 's-h';
    h.deps.runnerRecordsJoinProblem = () => null;
    h.deps.joinRunnerRecords = () => null;
    h.deps.joinObservabilityLog = async () => {};
    const s = new ProjectRelocationService(h.deps);
    const problem = await s.adoptEngineSlug(FROM, 'legacy-slug');
    expect(problem).not.toMatchObject({ code: 'RECENT_SESSION_WRITE' });
    expect(h.tool.applyMove).toHaveBeenCalledTimes(1);
  });

  // verify48 #39: the move of a project inside the one now moving rewrote its records.
  describe('the project around one just moved', () => {
    const innerFrom = path.join(FROM, 'a');
    const innerFolder = path.join(tmp, '.claude', 'projects', 'inner-a');
    const rolloutDir = path.join(tmp, '.codex', 'sessions', '2026', '11', '07');

    beforeEach(() => {
      fs.mkdirSync(innerFrom, { recursive: true });
      fs.mkdirSync(innerFolder, { recursive: true });
      fs.mkdirSync(rolloutDir, { recursive: true });
    });
    afterEach(() => {
      for (const p of [innerFrom, path.join(FROM, 'b'), innerFolder, path.join(tmp, '.codex', 'sessions')]) fs.rmSync(p, { recursive: true, force: true });
    });

    /** An old record of the inner project, which its move rewrites. */
    function oldRecord(file: string): string {
      fs.writeFileSync(file, '{}\n');
      const old = new Date(Date.now() - 3_600_000);
      fs.utimesSync(file, old, old);
      return file;
    }

    /** Move the inner project `a` to `b` — the tool rewrites its records as it carries them. */
    async function moveInner(h: Harness, s: ProjectRelocationService, records: string[]): Promise<void> {
      h.deps.canonicalSlug = async (slug) => (slug === 'inner-a' ? slug : null);
      h.deps.resolveProjectPath = async () => innerFrom;
      h.tool.applyMove.mockImplementationOnce(async () => {
        const at = new Date(Date.now());
        for (const f of records) {
          fs.appendFileSync(f, '{"cwd":"moved"}\n');
          fs.utimesSync(f, at, at);
        }
        return { journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: 'inner-a', to: 'inner-b' }, backupBytes: 10 };
      });
      const res = await s.apply('inner-a', { to: path.join(FROM, 'b'), confirmRecentWrites: true });
      expect(res).toMatchObject({ started: true });
      await s.waitFor(res.relocationId!, 5_000);
      h.deps.canonicalSlug = async (slug) => (slug === FROM_SLUG || slug === TO_SLUG ? slug : null);
      h.deps.resolveProjectPath = async (slug) => (slug === FROM_SLUG ? FROM : TO);
    }

    it('a Claude conversation of the inner project Hammoc never ran a turn of — the preview does not ask', async () => {
      const record = oldRecord(path.join(innerFolder, 's-t.jsonl'));
      const h = harness();
      judgingTool(h, [{ provider: 'claude', file: record }]);
      const s = new ProjectRelocationService(h.deps);
      await moveInner(h, s, [record]);
      expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: false, canApply: true });
    });

    it('a Codex conversation of the inner project the same — and a move without the confirmation starts', async () => {
      const rollout = oldRecord(path.join(rolloutDir, 'rollout-2026-11-07T00-00-00-thread-i.jsonl'));
      const h = harness();
      judgingTool(h, [{ provider: 'codex', file: rollout }]);
      const s = new ProjectRelocationService(h.deps);
      await moveInner(h, s, [rollout]);
      expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: false });
      const res = await s.apply(FROM_SLUG, { to: TO });
      expect(res).toMatchObject({ started: true });
      await s.waitFor(res.relocationId!, 5_000);
    });

    it('another project moved under that move\'s destination borrows nothing from it (verify49)', async () => {
      const other = path.join(tmp, 'other-project');
      const otherFolder = path.join(tmp, '.claude', 'projects', 'other-slug');
      fs.mkdirSync(other, { recursive: true });
      fs.mkdirSync(otherFolder, { recursive: true });
      const record = oldRecord(path.join(innerFolder, 's-t.jsonl'));
      const outside = oldRecord(path.join(otherFolder, 's-c.jsonl'));
      const h = harness();
      judgingTool(h, [{ provider: 'claude', file: outside }]);
      const s = new ProjectRelocationService(h.deps);
      // Written outside Hammoc during the inner move's span.
      const during = async () => {
        const at = new Date(Date.now());
        fs.utimesSync(outside, at, at);
      };
      h.deps.settleCaches = during;
      await moveInner(h, s, [record]);
      fs.mkdirSync(path.join(FROM, 'b'), { recursive: true }); // the fake tool moved no folder
      h.deps.canonicalSlug = async (slug) => (slug === 'other-slug' ? slug : null);
      h.deps.resolveProjectPath = async () => other;
      expect((await s.plan('other-slug', path.join(FROM, 'b', 'x'))).plan).toMatchObject({ needsConfirmation: true });
      fs.rmSync(otherFolder, { recursive: true, force: true });
      fs.rmSync(other, { recursive: true, force: true });
    });

    it('the outer project written outside Hammoc after that move — the preview still asks', async () => {
      const record = oldRecord(path.join(innerFolder, 's-t.jsonl'));
      const outside = oldRecord(transcript('s-o.jsonl'));
      const h = harness();
      judgingTool(h, [{ provider: 'claude', file: record }, { provider: 'claude', file: outside }]);
      const s = new ProjectRelocationService(h.deps);
      await moveInner(h, s, [record]);
      fs.writeFileSync(outside, '{"type":"user"}\n');
      const later = new Date(Date.now() + 2_000); // after the inner move's span, whatever the file clock
      fs.utimesSync(outside, later, later);
      expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: true });
    });
  });
});

// RU-09.1.1 v2 #42: agent-repo-move 0.5.4 also checks the folder records merge into, and Hammoc's
// own writes outlive a restart (the first settle after a boot meets what the closing engines wrote).
describe('#42 — the side records merge into, and Hammoc\'s writes across a restart', () => {
  const projects = path.join(tmp, '.claude', 'projects');
  const fromFolder = path.join(projects, FROM_SLUG);
  const toFolder = path.join(projects, TO_SLUG);
  const ownWrites = path.join(tmp, '.hammoc', OWN_WRITES_FILE);

  function judgingTool(h: Harness, files: string[]): void {
    h.tool.planMove.mockImplementation(async (o: { from: string; to: string; force?: boolean }) => {
      const notes = files
        .filter((f) => Date.now() - fs.statSync(f).mtimeMs < 120_000)
        .map((f) => ({ code: 'RECENT_SESSION_WRITE', level: o.force ? 'warn' : 'error', provider: 'claude', message: 'written 0s ago', path: f }) as PlanNote);
      return plan({ from: o.from, to: o.to, notes, blocked: notes.some((n) => n.level === 'error'), mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }] } });
    });
  }

  beforeEach(() => {
    fs.mkdirSync(fromFolder, { recursive: true });
    fs.mkdirSync(toFolder, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(fromFolder, { recursive: true, force: true });
    fs.rmSync(toFolder, { recursive: true, force: true });
    fs.rmSync(ownWrites, { force: true });
  });

  it('a run\'s rewrite in the folder records merge into is measured against the plan\'s destination', async () => {
    const merged = path.join(toFolder, 's-m.jsonl');
    fs.writeFileSync(merged, '{}\n');
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(merged, old, old);
    const h = harness();
    judgingTool(h, [merged]);
    const s = new ProjectRelocationService(h.deps);
    // A run that ended at the plan's destination rewrote the transcript.
    h.tool.applyMove.mockImplementationOnce(async () => {
      const at = new Date(Date.now());
      fs.utimesSync(merged, at, at);
      return { journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: 'moved-slug', to: TO_SLUG }, backupBytes: 10 };
    });
    h.deps.canonicalSlug = async (slug) => (slug === 'moved-slug' ? slug : null);
    const moved = path.join(tmp, 'moved-project');
    fs.mkdirSync(moved, { recursive: true });
    h.deps.resolveProjectPath = async () => moved;
    const res = await s.apply('moved-slug', { to: TO, confirmRecentWrites: true });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
    h.deps.canonicalSlug = async (slug) => (slug === FROM_SLUG ? slug : null);
    h.deps.resolveProjectPath = async () => FROM;
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: false });
    fs.rmSync(moved, { recursive: true, force: true });
  });

  it('a write in that folder outside Hammoc still asks', async () => {
    const merged = path.join(toFolder, 's-o.jsonl');
    fs.writeFileSync(merged, '{"type":"user"}\n');
    const h = harness();
    judgingTool(h, [merged]);
    const s = new ProjectRelocationService(h.deps);
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: true });
  });

  it('what a shutdown closes is Hammoc\'s to the next boot — the same-path merge is not held', async () => {
    const closed = path.join(fromFolder, 's-c.jsonl');
    fs.writeFileSync(closed, '{"type":"system"}\n');
    const h = harness();
    judgingTool(h, [closed]);
    h.deps.closingWrites = () => ({ closing: ['s-c'], resident: [], ended: [] });
    new ProjectRelocationService(h.deps).saveOwnWrites();

    // The next process: nothing of the last one in memory but the file.
    const booted = harness();
    judgingTool(booted, [closed]);
    const s = new ProjectRelocationService(booted.deps);
    s.restoreOwnWrites();
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: false });
  });

  it('a shutdown saves once: the exit after a signal finds the engines closed and changes nothing', () => {
    const h = harness();
    h.deps.closingWrites = () => ({ closing: ['s-c'], resident: [], ended: [] });
    const s = new ProjectRelocationService(h.deps);
    s.saveOwnWrites();
    h.deps.closingWrites = () => ({ closing: [], resident: [], ended: [] });
    s.saveOwnWrites();
    expect(JSON.parse(fs.readFileSync(ownWrites, 'utf8'))).toEqual([expect.objectContaining({ sessions: ['s-c'] })]);
  });

  it('#52: an idle engine a shutdown closes owns what it writes then — a Hammoc turn under it is not held', async () => {
    const closed = path.join(fromFolder, 's-r.jsonl');
    const endedAt = Date.now() - 20_000;
    fs.writeFileSync(closed, lineAt(endedAt - 1_000));
    const h = harness();
    h.deps.closingWrites = () => ({ closing: [], resident: ['s-r'], ended: [{ sessionId: 's-r', until: endedAt }] });
    new ProjectRelocationService(h.deps).saveOwnWrites();
    fs.appendFileSync(closed, '{"type":"last-prompt"}\n'); // the engine's farewell as it closes

    const booted = harness();
    judgingTool(booted, [closed]);
    const s = new ProjectRelocationService(booted.deps);
    s.restoreOwnWrites();
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: false });
  });

  it('#52: … but not a terminal resume of its session before the shutdown', async () => {
    const closed = path.join(fromFolder, 's-r.jsonl');
    const endedAt = Date.now() - 20_000;
    fs.writeFileSync(closed, `${lineAt(endedAt - 1_000)}${lineAt(Date.now() - 5_000, 'user')}`);
    const h = harness();
    h.deps.closingWrites = () => ({ closing: [], resident: ['s-r'], ended: [{ sessionId: 's-r', until: endedAt }] });
    new ProjectRelocationService(h.deps).saveOwnWrites();
    fs.appendFileSync(closed, '{"type":"last-prompt"}\n');

    const booted = harness();
    judgingTool(booted, [closed]);
    const s = new ProjectRelocationService(booted.deps);
    s.restoreOwnWrites();
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: true });
  });

  it('a turn that ended before the shutdown the same — up to its end, not after it', async () => {
    const ended = path.join(fromFolder, 's-e.jsonl');
    fs.writeFileSync(ended, '{"type":"assistant"}\n');
    const h = harness();
    judgingTool(h, [ended]);
    const endedAt = fs.statSync(ended).mtimeMs + 1_000;
    h.deps.closingWrites = () => ({ closing: [], resident: [], ended: [{ sessionId: 's-e', until: endedAt }] });
    new ProjectRelocationService(h.deps).saveOwnWrites();

    const booted = harness();
    judgingTool(booted, [ended]);
    const s = new ProjectRelocationService(booted.deps);
    s.restoreOwnWrites();
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: false });

    // The same session resumed outside Hammoc after the turn's end.
    const later = new Date(endedAt + 5_000);
    fs.utimesSync(ended, later, later);
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: true });
  });

  it('a run a shutdown came right after is kept too; a saved write past the check\'s window is not', async () => {
    const h = harness();
    fs.mkdirSync(path.dirname(ownWrites), { recursive: true });
    const old = Date.now() - 10 * 60_000;
    fs.writeFileSync(ownWrites, JSON.stringify([{ since: 0, until: old, sessions: ['s-old'] }, { since: 0, until: Date.now() + 60_000, sessions: ['s-new'] }, { nonsense: true }]));
    const s = new ProjectRelocationService(h.deps);
    s.restoreOwnWrites();
    s.saveOwnWrites();
    expect(JSON.parse(fs.readFileSync(ownWrites, 'utf8'))).toEqual([{ since: 0, until: expect.any(Number), sessions: ['s-new'] }]);
  });

  it('nothing saved, or a file that cannot be read: nothing is taken for Hammoc\'s', async () => {
    const write = path.join(fromFolder, 's-n.jsonl');
    fs.writeFileSync(write, '{}\n');
    const h = harness();
    judgingTool(h, [write]);
    const s = new ProjectRelocationService(h.deps);
    s.restoreOwnWrites();
    fs.mkdirSync(path.dirname(ownWrites), { recursive: true });
    fs.writeFileSync(ownWrites, 'not json');
    s.restoreOwnWrites();
    expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ needsConfirmation: true });
  });
});

// RU-09.1.1 v2 #41: a link's move leaves the records where they are — nothing arrives anywhere.
describe('#41 — a project reached through a link', () => {
  const linkFrom = path.join(tmp, 'link-from');
  const linkTarget = path.join(tmp, 'link-target');

  beforeEach(() => {
    fs.mkdirSync(path.join(linkTarget, 'child'), { recursive: true });
    fs.symlinkSync(linkTarget, linkFrom, 'junction');
  });
  afterEach(() => {
    fs.rmSync(linkFrom, { force: true, recursive: false });
    fs.rmSync(linkTarget, { recursive: true, force: true });
  });

  it('moving the link sets nothing aside and its project inside keeps its name', async () => {
    const h = harness();
    const realSlug = encodeClaudeProjectSlug(linkTarget);
    const childSlug = encodeClaudeProjectSlug(path.join(linkTarget, 'child'));
    h.deps.canonicalSlug = async (slug) => (slug === realSlug ? slug : null);
    h.deps.resolveProjectPath = async () => linkFrom;
    h.state.nested = [{ projectSlug: childSlug, projectPath: path.join(linkFrom, 'child') }];
    h.tool.planMove.mockImplementation(async () => plan({ from: linkFrom, to: TO, slug: { from: realSlug, to: realSlug } }));
    h.tool.applyMove.mockImplementation(async () => ({ journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: realSlug, to: realSlug }, backupBytes: 10 }));
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(realSlug, { to: TO });
    expect(res).toMatchObject({ started: true });
    const run = await s.waitFor(res.relocationId!, 5_000);
    expect(h.calls.filter((c) => c.startsWith('records:arrivals:'))).toEqual(['records:arrivals:']);
    expect(run?.result?.nested).toEqual([expect.objectContaining({ fromSlug: childSlug, toSlug: childSlug })]);
  });

  it('a records merge into a history that names the real path leaves the records under that spelling', async () => {
    const h = harness();
    const legacy = 'link-spelled-slug';
    h.deps.runnerRecordsJoinProblem = () => null;
    h.deps.joinRunnerRecords = () => null;
    h.deps.joinObservabilityLog = async () => {};
    h.deps.resolveProjectPath = async () => linkTarget;
    const realSlug = encodeClaudeProjectSlug(linkTarget);
    h.tool.planMove.mockImplementation(async () => plan({ from: linkFrom, to: linkFrom, alreadyMoved: true, slug: { from: legacy, to: realSlug } }));
    h.tool.applyMove.mockImplementation(async () => ({ journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: legacy, to: realSlug }, backupBytes: 10 }));
    const s = new ProjectRelocationService(h.deps);
    expect(await s.adoptEngineSlug(linkFrom, legacy)).toBeNull();
    expect(h.calls).toContain(`guarded-owner:${linkFrom}->${linkTarget}`);
    // verify73 #61: read under that spelling, the project's entry in the engine's config comes too.
    expect(h.calls).toContain(`engine-entry:${linkFrom}->${linkTarget}`);
  });

  it('a records merge whose engine entry cannot follow still finishes (verify73 #61)', async () => {
    const h = harness();
    const legacy = 'link-spelled-slug';
    h.deps.runnerRecordsJoinProblem = () => null;
    h.deps.joinRunnerRecords = () => null;
    h.deps.joinObservabilityLog = async () => {};
    h.deps.resolveProjectPath = async () => linkTarget;
    h.deps.moveEngineEntry = async () => {
      throw new Error('~/.claude.json is damaged');
    };
    const realSlug = encodeClaudeProjectSlug(linkTarget);
    h.tool.planMove.mockImplementation(async () => plan({ from: linkFrom, to: linkFrom, alreadyMoved: true, slug: { from: legacy, to: realSlug } }));
    h.tool.applyMove.mockImplementation(async () => ({ journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: legacy, to: realSlug }, backupBytes: 10 }));
    const s = new ProjectRelocationService(h.deps);
    expect(await s.adoptEngineSlug(linkFrom, legacy)).toBeNull();
    expect(h.calls).toContain(`guarded-owner:${linkFrom}->${linkTarget}`);
  });
});

// RU-09.1.1 v2 #43: which records moved is the tool's to say — the plan's pairs, and the journal's for an undo.
describe('#43 — the projects inside a moved folder are what the tool took', () => {
  const SUB = path.join(FROM, 'sub');

  it('one the plan names no pair for stays as it is: no runner, watch or screen follows it', async () => {
    const h = harness();
    h.state.nested = [{ projectSlug: 'left-slug', projectPath: SUB }];
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    expect(h.calls).toEqual(expect.arrayContaining(['runners:unload:left-slug', 'runners:reload:left-slug', 'map:left-slug->left-slug', 'watches:left-slug->left-slug']));
    expect(h.calls).toContain(`guarded-owner:${SUB}->${SUB}`);
    expect(h.calls.filter((c) => c.startsWith('runners:reload:')).sort()).toEqual([`runners:reload:${TO_SLUG}`, 'runners:reload:left-slug'].sort());
    expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toBeUndefined();
  });

  it('one with no pair under an unchanged name follows the folder (a link inside leading out)', async () => {
    const out = path.join(tmp, 'out-of-it');
    const inner = path.join(FROM, 'out');
    fs.mkdirSync(out, { recursive: true });
    fs.symlinkSync(out, inner, 'junction');
    const slug = encodeClaudeProjectSlug(inner);
    const h = harness();
    h.state.nested = [{ projectSlug: slug, projectPath: inner }];
    const s = new ProjectRelocationService(h.deps);
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    fs.rmSync(inner, { force: true, recursive: false });
    expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toEqual([{ fromSlug: slug, toSlug: slug, fromPath: inner, toPath: path.join(TO, 'out') }]);
  });

  it('an undo reads the journal: what its move took goes back, what it did not stays', async () => {
    const taken = path.join(TO, 'taken');
    const since = path.join(TO, 'since');
    const journal = path.join(tmp, '.agent-repo-move', 'journal', 'j1', 'journal.json');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, JSON.stringify({ meta: { mapping: { slugPairs: [{ from: 'taken-old', to: 'taken-slug' }] } } }));
    try {
      const h = harness();
      h.state.nested = [{ projectSlug: 'taken-slug', projectPath: taken }, { projectSlug: 'since-slug', projectPath: since }];
      const s = new ProjectRelocationService(h.deps);
      const res = await s.undo('j1');
      expect(res).toMatchObject({ started: true });
      await s.waitFor(res.relocationId!, 5_000);
      expect(h.calls).toContain('map:taken-slug->taken-old');
      expect(h.calls).toContain('runners:reload:since-slug');
      expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toEqual([{ fromSlug: 'taken-slug', toSlug: 'taken-old', fromPath: taken, toPath: path.join(FROM, 'taken') }]);
    } finally {
      fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    }
  });

  it('a journal that kept no pairs tells nothing: the projects inside go by their paths', async () => {
    const h = harness();
    const inner = path.join(TO, 'old-journal');
    const slug = encodeClaudeProjectSlug(inner);
    h.state.nested = [{ projectSlug: slug, projectPath: inner }];
    const s = new ProjectRelocationService(h.deps);
    const res = await s.undo('j1');
    await s.waitFor(res.relocationId!, 5_000);
    expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toEqual([expect.objectContaining({ fromPath: inner, toPath: path.join(FROM, 'old-journal') })]);
  });

  it('an undo settles the moving records while a link to them still leads there; an unfinished one touches nothing', async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    const res = await s.undo('j1');
    await s.waitFor(res.relocationId!, 5_000);
    expect(h.calls).toContain(`records:settle:${TO}`);

    const held = harness();
    held.tool.listMoves.mockResolvedValue([summary({ status: 'rollback-incomplete' })]);
    const again = new ProjectRelocationService(held.deps);
    const retried = await again.undo('j1');
    await again.waitFor(retried.relocationId!, 5_000);
    expect(held.calls.some((c) => c.startsWith('records:settle:'))).toBe(false);
  });

  it('the settle of a forgotten move finds a project inside under a link\'s spelling, and tells what its pairs moved', async () => {
    const place = path.join(tmp, 'settle-place');
    const via = path.join(tmp, 'settle-via');
    const origin = path.join(tmp, 'settle-old');
    const moved = path.join(place, 'Moved');
    const card = path.join(via, 'Moved', 'App');
    fs.mkdirSync(path.join(moved, 'App'), { recursive: true });
    fs.symlinkSync(place, via, 'junction');
    const journal = path.join(tmp, '.agent-repo-move', 'journal', 'j-settle', 'journal.json');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, '{}');
    try {
      const h = harness();
      h.state.nested = [{ projectSlug: 'sub-to', projectPath: card }, { projectSlug: 'left-slug', projectPath: path.join(moved, 'Left') }];
      h.tool.planMove.mockImplementation(async () => plan({ from: origin, to: moved, mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: 'sub-old', to: 'sub-to' }] } }));
      const s = new ProjectRelocationService(h.deps);
      expect(await s.settleForgottenMove({ id: 'j-settle', from: origin, to: moved, slugPairs: [], steps: [], backupForgotten: true })).toBeNull();
      expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toEqual([{ fromSlug: 'sub-old', toSlug: 'sub-to', fromPath: path.join(origin, 'App'), toPath: card }]);
      expect(h.calls).toContain('runners:reload:left-slug');
    } finally {
      fs.rmSync(via, { force: true, recursive: false });
      fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    }
  });

  // RU-09.1.1 v2 #48 (agent-repo-move 0.5.6): the folder given through a link, a project inside
  // registered as the real path was written under the real path — and came from the real one.
  it('the settle of a forgotten move takes a project inside registered as the real path back to the real path it came from', async () => {
    const place = path.join(tmp, 'settle48-place');
    const via = path.join(tmp, 'settle48-via');
    const card = path.join(place, 'Moved', 'App');
    fs.mkdirSync(card, { recursive: true });
    fs.symlinkSync(place, via, 'junction');
    const journal = path.join(tmp, '.agent-repo-move', 'journal', 'j-settle-48', 'journal.json');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, '{}');
    try {
      const h = harness();
      h.state.nested = [{ projectSlug: 'sub-to', projectPath: card }];
      const ends = { from: path.join(via, 'Old'), to: path.join(via, 'Moved'), fromEngine: path.join(place, 'Old'), toEngine: path.join(place, 'Moved') };
      h.tool.planMove.mockImplementation(async () => plan({ ...ends, mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: 'sub-old', to: 'sub-to' }] } }));
      const s = new ProjectRelocationService(h.deps);
      expect(await s.settleForgottenMove({ id: 'j-settle-48', from: ends.from, to: ends.to, slugPairs: [], steps: [], backupForgotten: true })).toBeNull();
      expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toEqual([{ fromSlug: 'sub-old', toSlug: 'sub-to', fromPath: path.join(place, 'Old', 'App'), toPath: card }]);
    } finally {
      fs.rmSync(via, { force: true, recursive: false });
      fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    }
  });

  // #48 (agent-repo-move 0.5.7): moved where no link is, the two spellings came to one path — the
  // plan's spelling table tells each project inside where it came from.
  it('the settle of a forgotten move takes a project inside back by the spelling its plan kept', async () => {
    const place = path.join(tmp, 'settle48b-place');
    const card = path.join(tmp, 'settle48b-else', 'Moved', 'App');
    fs.mkdirSync(card, { recursive: true });
    const journal = path.join(tmp, '.agent-repo-move', 'journal', 'j-settle-48b', 'journal.json');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, '{}');
    try {
      const h = harness();
      h.state.nested = [{ projectSlug: 'sub-to', projectPath: card }];
      const to = path.dirname(card);
      const ends = { from: path.join(tmp, 'settle48b-via', 'Old'), to, fromEngine: path.join(place, 'Old'), toEngine: to };
      const pathPairs = [{ from: path.join(place, 'Old', 'App'), to: card }, { from: ends.from, to }];
      h.tool.planMove.mockImplementation(async () => plan({ ...ends, mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: 'sub-old', to: 'sub-to' }], pathPairs } }));
      const s = new ProjectRelocationService(h.deps);
      expect(await s.settleForgottenMove({ id: 'j-settle-48b', from: ends.from, to, slugPairs: [], steps: [], backupForgotten: true })).toBeNull();
      expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toEqual([{ fromSlug: 'sub-old', toSlug: 'sub-to', fromPath: path.join(place, 'Old', 'App'), toPath: card }]);
    } finally {
      fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    }
  });

  // verify55 new-B: the pairs seen from the folder name it twice when the move merged two names.
  it('the settle of a forgotten move takes a project under two names from the name the engine reads', async () => {
    const origin = path.join(tmp, 'settle-two-old');
    const moved = path.join(tmp, 'settle-two-new');
    const engineName = encodeClaudeProjectSlug(path.join(origin, 'App'));
    fs.mkdirSync(path.join(moved, 'App'), { recursive: true });
    const journal = path.join(tmp, '.agent-repo-move', 'journal', 'j-settle-two', 'journal.json');
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, '{}');
    try {
      const h = harness();
      h.state.nested = [{ projectSlug: 'sub-to', projectPath: path.join(moved, 'App') }];
      h.tool.planMove.mockImplementation(async () => plan({ from: origin, to: moved, mapping: { ci: false, lenient: true, dirPairs: [], slugPairs: [{ from: engineName, to: 'sub-to' }, { from: 'sub-old', to: 'sub-to' }] } }));
      const s = new ProjectRelocationService(h.deps);
      expect(await s.settleForgottenMove({ id: 'j-settle-two', from: origin, to: moved, slugPairs: [], steps: [], backupForgotten: true })).toBeNull();
      expect(h.events.find((e) => e.event === 'project:relocated')?.data.nested).toEqual([{ fromSlug: engineName, toSlug: 'sub-to', fromPath: path.join(origin, 'App'), toPath: path.join(moved, 'App') }]);
    } finally {
      fs.rmSync(moved, { recursive: true, force: true });
      fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    }
  });
});

// RU-09.1.1 v2 verify83 new-C (#73): a settle's records-only move that failed either rolled back
// whole — tried again at a restart — or left itself held, whose undo settles this one again.
describe("#73 — the two ways a settle's records-only move fails", () => {
  const origin = path.join(tmp, 'settle73-old');
  const moved = path.join(tmp, 'settle73-new');
  const journal = path.join(tmp, '.agent-repo-move', 'journal', 'j-settle-73', 'journal.json');
  beforeEach(() => {
    fs.mkdirSync(moved, { recursive: true });
    fs.mkdirSync(path.dirname(journal), { recursive: true });
    fs.writeFileSync(journal, '{}');
  });
  afterEach(() => {
    fs.rmSync(moved, { recursive: true, force: true });
    fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    resetForgottenMoveSettlesForTests();
    registerForgottenMoveSettler(null);
  });
  const forgotten = { id: 'j-settle-73', from: origin, to: moved, slugPairs: [], steps: [], backupForgotten: true };
  const failingWith = (rollbackIncomplete: boolean) => {
    const h = harness();
    h.tool.planMove.mockImplementation(async () => plan({ from: origin, to: moved }));
    h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('database is locked'), { code: 'CODEX_DB_LOCKED', journalId: 'j-new', rollbackIncomplete }));
    return h;
  };

  it('its rollback left incomplete: its own reason, naming the move now held', async () => {
    const s = new ProjectRelocationService(failingWith(true).deps);
    expect(await s.settleForgottenMove(forgotten)).toEqual({ reason: 'apply-incomplete', code: 'CODEX_DB_LOCKED', message: 'database is locked', journalId: 'j-new' });
    expect(relocationGate.unfinishedJournals().map((j) => j.journalId)).toContain('j-new');
  });

  it('rolled back whole: apply-failed, as before', async () => {
    const s = new ProjectRelocationService(failingWith(false).deps);
    expect(await s.settleForgottenMove(forgotten)).toEqual({ reason: 'apply-failed', code: 'CODEX_DB_LOCKED', message: 'database is locked' });
    expect(relocationGate.unfinishedJournals()).toEqual([]);
  });

  it("neither is tried again by itself; the held move's undo opens apply-incomplete again", async () => {
    const tries = vi.fn<(m: unknown) => Promise<{ reason: 'apply-incomplete' | 'apply-failed' }>>();
    registerForgottenMoveSettler(tries as never);
    for (const reason of ['apply-incomplete', 'apply-failed'] as const) {
      tries.mockReset();
      tries.mockResolvedValue({ reason });
      resetForgottenMoveSettlesForTests();
      const m = { ...forgotten, id: `j-${reason}` };
      await settleForgottenMoves(tmp, [m]);
      await forgottenMoveSettlesIdle();
      vi.useFakeTimers({ now: Date.now() + 3_600_000 });
      try {
        await settleForgottenMoves(tmp, [m]);
      } finally {
        vi.useRealTimers();
      }
      await forgottenMoveSettlesIdle();
      expect(tries, reason).toHaveBeenCalledTimes(1);
      retryForgottenMoveSettle(m.id);
      await settleForgottenMoves(tmp, [m]);
      await forgottenMoveSettlesIdle();
      expect(tries, reason).toHaveBeenCalledTimes(2);
    }
  });
});

// RU-09.1.1 v2 verify83 new-F (#76, owner answer Q37 ⓐ): the list tells an undo the server refuses — one judgment for both.
describe('#76 — a listed move the server never undoes is not undoable, and says why', () => {
  it('a move of a folder stays undoable; a rename of the same path’s records is not, in the list and the undo alike', async () => {
    const h = harness();
    const rename = summary({ id: 'j-rename', from: TO, to: TO, slug: { from: 'legacy-slug', to: TO_SLUG } });
    h.tool.listMoves.mockResolvedValue([rename, summary()]);
    h.deps.canonicalSlug = async (slug) => slug;
    h.deps.resolveProjectPath = async () => TO;
    const s = new ProjectRelocationService(h.deps);
    const all = await s.list({});
    expect(all.find((r) => r.journalId === 'j1')).toMatchObject({ undoable: true });
    expect(all.find((r) => r.journalId === 'j1')?.notUndoableReason).toBeUndefined();
    expect(all.find((r) => r.journalId === 'j-rename')).toMatchObject({ undoable: false, notUndoableReason: 'engine-name-rename' });
    // The project's last move is that rename: no undo offered for it.
    expect(await s.list({ projectSlug: TO_SLUG })).toEqual([expect.objectContaining({ journalId: 'j-rename', undoable: false, notUndoableReason: 'engine-name-rename' })]);
    expect(await s.undo('j-rename')).toMatchObject({ started: false, rejected: 'not-undoable', details: { code: 'ENGINE_NAME_RENAME' } });
  });
});

// RU-09.1.1 v2 verify40 #36: the session marker older Hammoc wrote never refuses a merge.
describe('verify40 #36 — the legacy session marker', () => {
  const projects = path.join(tmp, '.claude', 'projects');
  const marker = (slug: string) => path.join(projects, slug, '.bmad-current-session');
  const named: string[] = [];

  afterEach(() => {
    for (const slug of [FROM_SLUG, PROVISIONAL, ...named.splice(0)]) fs.rmSync(path.join(projects, slug), { recursive: true, force: true });
  });

  it('is removed from both histories before the preview and the move are planned', async () => {
    for (const slug of [FROM_SLUG, PROVISIONAL]) {
      fs.mkdirSync(path.join(projects, slug), { recursive: true });
      fs.writeFileSync(marker(slug), `session-of-${slug}`);
    }
    const h = harness();
    const seen: boolean[] = [];
    h.tool.planMove.mockImplementation(async () => {
      seen.push(fs.existsSync(marker(FROM_SLUG)) || fs.existsSync(marker(PROVISIONAL)));
      return plan();
    });
    const s = new ProjectRelocationService(h.deps);
    expect((await s.plan(FROM_SLUG, TO)).plan).toBeDefined();
    for (const slug of [FROM_SLUG, PROVISIONAL]) fs.writeFileSync(marker(slug), `session-of-${slug}`);
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
    expect(seen).toEqual([false, false]);
  });

  // verify70 new-A: 1.9.0 on POSIX named a folder without the leading hyphen, and one for each link —
  // no slug of the move names them, and the tool still merges them by the path their index holds.
  it('is removed from the folders no slug of the move names, before the preview and the move are planned', async () => {
    const elsewhere = ['tmp-old-spelling', 'tmp-link-to-app'];
    named.push(...elsewhere);
    for (const name of elsewhere) {
      fs.mkdirSync(path.join(projects, name), { recursive: true });
      fs.writeFileSync(marker(name), `session-of-${name}`);
    }
    const h = harness();
    const seen: boolean[] = [];
    h.tool.planMove.mockImplementation(async () => {
      seen.push(elsewhere.some((name) => fs.existsSync(marker(name))));
      return plan();
    });
    const s = new ProjectRelocationService(h.deps);
    expect((await s.plan(FROM_SLUG, TO)).plan).toBeDefined();
    for (const name of elsewhere) fs.writeFileSync(marker(name), `session-of-${name}`);
    const res = await s.apply(FROM_SLUG, { to: TO });
    expect(res).toMatchObject({ started: true });
    await s.waitFor(res.relocationId!, 5_000);
    expect(seen).toEqual([false, false]);
  });
});

// SR-D v2 #15: a browser offline when a move finished catches up from the finished runs.
describe('SR-D v2 #15 — finished runs for the reconnect catch-up', () => {
  it('lists finish events after a cursor, oldest first; a cursor from another epoch reads from the start', async () => {
    const h = harness();
    const s = new ProjectRelocationService(h.deps);
    const start = s.finishedSince();
    expect(start).toMatchObject({ latest: 0, events: [] });

    const ok = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(ok.relocationId!, 5_000);
    h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'SOURCE_BUSY', rollbackIncomplete: false }));
    const bad = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(bad.relocationId!, 5_000);

    const all = s.finishedSince({ epoch: start.epoch, after: 0 });
    expect(all.latest).toBe(2);
    expect(all.events.map((e) => [e.type, e.event.relocationId])).toEqual([
      ['relocated', ok.relocationId],
      ['failed', bad.relocationId],
    ]);
    expect(all.events[0].event).toMatchObject({ fromSlug: FROM_SLUG, toSlug: TO_SLUG });
    expect(s.finishedSince({ epoch: start.epoch, after: 1 }).events.map((e) => e.event.relocationId)).toEqual([bad.relocationId]);
    expect(s.finishedSince({ epoch: start.epoch, after: 2 }).events).toEqual([]);
    // A cursor taken before a restart: every run this process kept is news to it.
    expect(s.finishedSince({ epoch: 'before-restart', after: 2 }).events).toHaveLength(2);
  });
});

// RU-09.1.1 v2 #50: a move the tool's command line made takes the runner records; the list follows it.
describe('#50 — the runners of a move made outside Hammoc', () => {
  const journal = path.join(tmp, '.agent-repo-move', 'journal', 'cli1');
  const runnerCalls = (h: Harness) => h.calls.filter((c) => c.startsWith('runners:'));

  afterEach(() => fs.rmSync(path.join(tmp, '.agent-repo-move'), { recursive: true, force: true }));

  it('the next relocation list reads the runners of each pair the journal took again — once, and again at its undo', async () => {
    fs.mkdirSync(journal, { recursive: true });
    fs.writeFileSync(path.join(journal, 'journal.json'), JSON.stringify({ meta: { mapping: { slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: 'inner-a', to: 'inner-b' }] } } }));
    const h = harness();
    h.tool.listMoves.mockResolvedValue([]);
    const s = new ProjectRelocationService(h.deps);
    await s.detectUnfinishedOnBoot(); // what the boot's runner restore read
    h.tool.listMoves.mockResolvedValue([summary({ id: 'cli1' })]);
    await s.list({});
    expect(runnerCalls(h)).toEqual([
      `runners:unload:${FROM_SLUG}`, `runners:unload:${TO_SLUG}`, `runners:reload:${FROM_SLUG}`, `runners:reload:${TO_SLUG}`,
      'runners:unload:inner-a', 'runners:unload:inner-b', 'runners:reload:inner-a', 'runners:reload:inner-b',
    ]);
    h.calls.length = 0;
    await s.list({ state: 'unfinished' });
    expect(runnerCalls(h)).toEqual([]);
    // Undone from the command line: the records went back — read again.
    h.tool.listMoves.mockResolvedValue([summary({ id: 'cli1', status: 'rolled-back', undoneAt: '2026-10-10T00:05:00Z' })]);
    await s.list({});
    expect(runnerCalls(h)).toContain(`runners:reload:${FROM_SLUG}`);
  });

  it('a pair with a runner going is left as it is', async () => {
    const h = harness();
    h.tool.listMoves.mockResolvedValue([]);
    const s = new ProjectRelocationService(h.deps);
    await s.detectUnfinishedOnBoot();
    h.state.runners = 1;
    h.tool.listMoves.mockResolvedValue([summary({ id: 'cli1' })]);
    await s.list({});
    expect(runnerCalls(h)).toEqual([]);
  });

  it('a move Hammoc ran is followed by its own cleanup, not read twice', async () => {
    const h = harness();
    h.tool.listMoves.mockResolvedValue([]);
    const s = new ProjectRelocationService(h.deps);
    await s.detectUnfinishedOnBoot();
    h.tool.applyMove.mockImplementation(async () => {
      h.tool.listMoves.mockResolvedValue([summary()]);
      return { journalId: 'j1', journalDir: '', steps: 1, warnings: [], slug: { from: FROM_SLUG, to: TO_SLUG }, backupBytes: 10 };
    });
    const res = await s.apply(FROM_SLUG, { to: TO });
    await s.waitFor(res.relocationId!, 5_000);
    expect(runnerCalls(h).length).toBeGreaterThan(0); // the cleanup's
    h.calls.length = 0;
    await s.list({});
    expect(runnerCalls(h)).toEqual([]);
  });
});

describe('RU-09.1.1 v2 verify79 (#64 – #69)', () => {
  const folder = path.join(tmp, '.claude', 'projects', FROM_SLUG);
  const other = path.join(tmp, '.claude', 'projects', 'other-side');
  beforeEach(() => {
    fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  });

  // #64: the tool names the first recent transcript of each folder and each rollout; Hammoc judged them one by one.
  it('#64 the recent-write warning is Hammoc\'s one note, naming the write it judged outside', async () => {
    const mine = path.join(folder, 's-h.jsonl');
    const outside = path.join(folder, 's-out.jsonl');
    const mineElsewhere = path.join(other, 's-h2.jsonl');
    for (const f of [mine, outside, mineElsewhere]) fs.writeFileSync(f, '{"type":"assistant"}\n');
    const h = harness();
    h.tool.planMove.mockImplementation(async (o: { from: string; to: string; force?: boolean }) => {
      const level = o.force ? 'warn' : 'error';
      // As the tool words it: the first recent transcript it meets in each folder — here Hammoc's.
      const notes = [mine, mineElsewhere].map((f) => ({ code: 'RECENT_SESSION_WRITE', level, provider: 'claude', path: f, message: `Session ${path.basename(f, '.jsonl')} written 0s ago; pass --force` }) as PlanNote);
      return plan({ from: o.from, to: o.to, notes, blocked: !o.force });
    });
    h.deps.hammocWroteTranscript = (id) => id !== 's-out';
    const preview = (await new ProjectRelocationService(h.deps).plan(FROM_SLUG, TO)).plan!;
    const recent = preview.notes.filter((n) => n.code === 'RECENT_SESSION_WRITE');
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ level: 'error', path: outside });
    expect(recent[0].message).toMatch(/^Session s-out was written \d+s ago outside Hammoc\.$/);
    expect(preview).toMatchObject({ needsConfirmation: true, canApply: true });
  });

  // #65: once a link on the way to the origin is gone, the tool takes the folder back to its real path.
  it('#65 an undo names where the tool took the folder back, and the records\' owners follow it there', async () => {
    const h = harness();
    const real = path.join(tmp, 'place', 'proj');
    h.tool.undoFolderStep.mockResolvedValueOnce({ from: TO, to: real, problem: null });
    const s = new ProjectRelocationService(h.deps);
    const res = await s.undo('j1');
    const run = await s.waitFor(res.relocationId!, 5_000);
    expect(run?.result).toMatchObject({ kind: 'undo', toPath: real });
    expect(h.calls).toContain(`guarded-owner:${TO}->${real}`);
  });

  // verify83 new-E (#75): reloading the runners reads the project's settings and so its guarded
  // record — the owner names the new path first, or that read warns the record is not the project's.
  it("#75 each pair's record owner moves before its runners reload — the project and the ones inside", async () => {
    const inner = path.join(FROM, 'inner');
    const h = harness();
    h.state.nested = [{ projectSlug: 'inner-slug', projectPath: inner }];
    const s = new ProjectRelocationService(h.deps);
    const run = await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
    expect(run?.status).toBe('succeeded');
    const owners = h.calls.map((c, i) => [c, i] as const).filter(([c]) => c.startsWith('guarded-owner:'));
    const reloads = h.calls.map((c, i) => [c, i] as const).filter(([c]) => c.startsWith('runners:reload:'));
    expect(owners).toHaveLength(2);
    expect(reloads).toHaveLength(2);
    // Pair by pair: owner, then that pair's runners.
    expect(owners[0][1]).toBeLessThan(reloads[0][1]);
    expect(owners[1][1]).toBeLessThan(reloads[1][1]);
    expect(reloads[0][1]).toBeLessThan(owners[1][1]);
  });

  // #66: the tool notes each file it kept, by where it stood before the record folders were renamed back.
  it('#66 an undo\'s "kept" notes come once each, with their number', async () => {
    const h = harness();
    const kept = (n: number) => ({ code: 'KEPT_LATER_CHANGES', path: path.join(tmp, 'gone-slug', `f${n}.jsonl`), message: `kept later changes in f${n}` });
    h.tool.undoMove.mockResolvedValueOnce({
      journalId: 'j1', from: TO, to: FROM, status: 'rolled-back', slug: { from: TO_SLUG, to: FROM_SLUG }, failures: [],
      notes: [kept(1), kept(2), { code: 'SOURCE_DELETE_FAILED', path: FROM, message: 'x' }, kept(3), { code: 'KEPT_RECREATED', path: path.join(tmp, 'gone-slug', 'r'), message: 'kept r' }],
    });
    const s = new ProjectRelocationService(h.deps);
    const run = await s.waitFor((await s.undo('j1')).relocationId!, 5_000);
    expect(run?.result?.warnings).toEqual([
      { code: 'KEPT_LATER_CHANGES', count: 3, message: expect.stringContaining('3 file(s)') },
      { code: 'SOURCE_DELETE_FAILED', path: FROM, message: 'x' },
      { code: 'KEPT_RECREATED', count: 1, message: expect.stringContaining('1 file(s)') },
    ]);
  });

  // #68: the screens word a step by what it does; the tool's label is its English log line.
  it('#68 progress events carry what each step does — a move\'s op kind, an undo\'s step type', async () => {
    const h = harness();
    h.tool.undoMove.mockImplementationOnce(async (o?: { log?: (p: unknown) => void }) => {
      o?.log?.({ code: 'UNDONE', type: 'rename', path: 'x', message: 'undone  rename x', index: 1, total: 1 });
      return { journalId: 'j1', from: TO, to: FROM, status: 'rolled-back', slug: { from: TO_SLUG, to: FROM_SLUG }, failures: [], notes: [] };
    });
    const s = new ProjectRelocationService(h.deps);
    await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
    await s.waitFor((await s.undo('j1')).relocationId!, 5_000);
    const steps = h.events.filter((e) => e.event === 'project:relocation-progress').map((e) => e.data);
    expect(steps).toEqual([
      expect.objectContaining({ kind: 'apply', provider: 'repo', stepKind: 'move-dir' }),
      expect.objectContaining({ kind: 'undo', stepKind: 'rename' }),
    ]);
  });

  // #69: two names of a moving path whose records go to one new name — since agent-repo-move 0.5.10
  // the tool leaves the old name's with a conflict note; Hammoc joins them first (verify81 new-A).
  describe('#69 two renames to one place', () => {
    const runners = path.join(tmp, '.hammoc', 'script-runner');
    afterEach(() => fs.rmSync(runners, { recursive: true, force: true }));

    describe('a project inside, its runner records under its engine name and its old long name', () => {
      // An inner project whose path is over 200 characters: the engine shortens its name, 1.9.0 wrote it whole.
      const inner = path.join(FROM, 'a'.repeat(50), 'b'.repeat(50), 'c'.repeat(50), 'app');
      const engine = encodeClaudeProjectSlug(inner);
      const legacy = legacyClaudeProjectSlugs(inner)[0];
      const moved = movedClaudeProjectSlug(inner, FROM, path.resolve(TO));
      const instance = (slug: string, id: string) => {
        fs.mkdirSync(path.join(runners, slug, id), { recursive: true });
        fs.writeFileSync(path.join(runners, slug, id, 'meta.json'), '{"state":"paused"}');
      };

      const logs = path.join(tmp, '.hammoc', 'observability');
      afterEach(() => fs.rmSync(logs, { recursive: true, force: true }));
      const log = (slug: string, id: string) => {
        fs.mkdirSync(logs, { recursive: true });
        fs.writeFileSync(path.join(logs, `${slug}.jsonl`), `${JSON.stringify({ id })}\n`);
      };

      /**
       * The tool's Hammoc renames as agent-repo-move 0.5.10 plans them (verify81 new-A): of the two
       * names going to the moved one, the engine's takes it; the other is left with its kind's
       * conflict note, naming the record left (`from`) and the place taken (`path`).
       */
      function runnerTool(h: Harness): void {
        h.tool.planMove.mockImplementation(async (o: { from: string; to: string }) => {
          const ops: MovePlan['ops'] = [];
          const notes: PlanNote[] = [];
          for (const [root, code, level, file] of [[runners, 'HAMMOC_RUNNER_DIR_CONFLICT', 'warn', ''], [logs, 'HAMMOC_OBSERVABILITY_CONFLICT', 'info', '.jsonl']] as const) {
            let taken = false;
            for (const n of [engine, legacy]) {
              const [from, to] = [path.join(root, `${n}${file}`), path.join(root, `${moved}${file}`)];
              if (!fs.existsSync(from)) continue;
              if (taken) notes.push({ code, level, provider: 'hammoc', path: to, from, message: `${to} is where another record goes in this move` } as PlanNote);
              else ops.push({ phase: 'rename', provider: 'hammoc', kind: 'rename', from, to, label: `${from} -> ${to}` } as MovePlan['ops'][number]);
              taken = true;
            }
          }
          return plan({ from: o.from, to: o.to, ops, notes });
        });
        h.tool.applyMove.mockImplementation(async (p: MovePlan) => {
          for (const op of p.ops) fs.renameSync(op.from as string, op.to as string);
          return { journalId: 'j1', journalDir: '', steps: p.ops.length, warnings: [], slug: { from: FROM_SLUG, to: TO_SLUG }, backupBytes: 10 };
        });
        h.deps.runnerRecordsJoinProblem = (f, i) => runnerRecordsJoinProblem(f, i, runners);
        h.deps.joinRunnerRecords = (f, i) => joinRunnerRecords(f, i, runners);
        h.deps.joinObservabilityLog = async (f, i) => {
          fs.appendFileSync(path.join(logs, `${i}.jsonl`), fs.readFileSync(path.join(logs, `${f}.jsonl`), 'utf8'));
          fs.rmSync(path.join(logs, `${f}.jsonl`));
        };
      }

      it('the move joins them first and carries them all to the one new name', async () => {
        // The engine's name is shortened, the old one whole (B-03-04 E27 ②).
        expect(engine.length).toBeLessThanOrEqual(208);
        expect(legacy.length).toBeGreaterThan(200);
        instance(engine, 'inst-e');
        instance(legacy, 'inst-f');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        const s = new ProjectRelocationService(h.deps);
        expect((await s.plan(FROM_SLUG, TO)).plan).toMatchObject({ canApply: true, blockers: [] });
        const run = await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
        expect(run?.status).toBe('succeeded');
        expect(fs.readdirSync(path.join(runners, moved)).sort()).toEqual(['inst-e', 'inst-f']);
        expect(fs.existsSync(path.join(runners, engine))).toBe(false);
        expect(fs.existsSync(path.join(runners, legacy))).toBe(false);
      });

      // verify81 new-A ③: the logs of the two names come to the moved name together, none left behind.
      it('their observability logs join under the moved name, which the preview does not call left behind', async () => {
        log(engine, 'call-e');
        log(legacy, 'call-f');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        const s = new ProjectRelocationService(h.deps);
        const preview = (await s.plan(FROM_SLUG, TO)).plan!;
        expect(preview).toMatchObject({ canApply: true, blockers: [] });
        expect(preview.notes.map((n) => n.code)).not.toContain('HAMMOC_OBSERVABILITY_CONFLICT');
        const run = await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
        expect(run?.status).toBe('succeeded');
        const calls = fs.readFileSync(path.join(logs, `${moved}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
        expect(calls.sort()).toEqual(['call-e', 'call-f']);
        expect(fs.existsSync(path.join(logs, `${legacy}.jsonl`))).toBe(false);
      });

      it('a log already at the moved name is another\'s: the old one keeps its name, and the preview says so', async () => {
        log(legacy, 'call-f');
        log(moved, 'call-there');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        h.tool.planMove.mockImplementation(async (o: { from: string; to: string }) => plan({
          from: o.from,
          to: o.to,
          ops: [],
          notes: [{ code: 'HAMMOC_OBSERVABILITY_CONFLICT', level: 'info', provider: 'hammoc', path: path.join(logs, `${moved}.jsonl`), from: path.join(logs, `${legacy}.jsonl`), message: 'already exists' } as PlanNote],
        }));
        h.deps.runnerRecordsJoinProblem = () => null;
        h.deps.joinObservabilityLog = vi.fn(async () => {});
        const s = new ProjectRelocationService(h.deps);
        expect((await s.plan(FROM_SLUG, TO)).plan!.notes.map((n) => n.code)).toContain('HAMMOC_OBSERVABILITY_CONFLICT');
        const run = await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
        expect(run?.status).toBe('succeeded');
        expect(h.deps.joinObservabilityLog).not.toHaveBeenCalled();
      });

      it('ones that cannot be joined (one instance under both) are refused before anything moves', async () => {
        instance(engine, 'inst-x');
        instance(legacy, 'inst-x');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        const s = new ProjectRelocationService(h.deps);
        const preview = (await s.plan(FROM_SLUG, TO)).plan!;
        expect(preview).toMatchObject({ canApply: false });
        expect(preview.blockers.map((b) => b.code)).toEqual(['HAMMOC_RUNNER_DIR_CONFLICT']);
        expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'blocked' });
        expect(h.tool.applyMove).not.toHaveBeenCalled();
        expect(fs.readdirSync(path.join(runners, engine))).toEqual(['inst-x']);
        expect(fs.readdirSync(path.join(runners, legacy))).toEqual(['inst-x']);
      });

      // verify83 new-D (#74): the old name the join emptied is none of the move's pairs — its runners
      // stayed listed under it beside the moved name's.
      it('#74 the runners loaded under the emptied old name leave memory with the move', async () => {
        instance(engine, 'inst-e');
        instance(legacy, 'inst-f');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        const s = new ProjectRelocationService(h.deps);
        const run = await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
        expect(run?.status).toBe('succeeded');
        const unload = h.calls.indexOf(`runners:unload:${legacy}`);
        expect(unload).toBeGreaterThanOrEqual(0);
        expect(h.calls).toContain(`runners:reload:${legacy}`);
        // Dropped before the move's pairs load the joined records.
        expect(unload).toBeLessThan(h.calls.findIndex((c) => c.startsWith('runners:reload:') && c !== `runners:reload:${legacy}`));
      });

      it('#74 a rollback left incomplete keeps the join, and memory leaves the old name too', async () => {
        instance(engine, 'inst-e');
        instance(legacy, 'inst-f');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'GIT_FAILED', journalId: 'j9', rollbackIncomplete: true }));
        const s = new ProjectRelocationService(h.deps);
        const run = await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
        expect(run?.status).toBe('failed');
        expect(fs.existsSync(path.join(runners, legacy))).toBe(false);
        expect(h.calls).toContain(`runners:unload:${legacy}`);
        expect(h.calls).toContain(`runners:reload:${legacy}`);
      });

      it("#74 a move rolled back whole takes the join back, and the old name's runners stay in memory", async () => {
        instance(engine, 'inst-e');
        instance(legacy, 'inst-f');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        h.tool.applyMove.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'SOURCE_BUSY', journalId: 'j9', rollbackIncomplete: false }));
        const s = new ProjectRelocationService(h.deps);
        const run = await s.waitFor((await s.apply(FROM_SLUG, { to: TO })).relocationId!, 5_000);
        expect(run?.status).toBe('failed');
        expect(fs.readdirSync(path.join(runners, legacy))).toEqual(['inst-f']);
        expect(h.calls).not.toContain(`runners:unload:${legacy}`);
      });

      it('a move refused after the join leaves the records as they were', async () => {
        instance(engine, 'inst-e');
        instance(legacy, 'inst-f');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        h.state.freeBytes = 1; // a blocker only the plan inside the window tells
        const s = new ProjectRelocationService(h.deps);
        expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'blocked' });
        expect(fs.readdirSync(path.join(runners, engine))).toEqual(['inst-e']);
        expect(fs.readdirSync(path.join(runners, legacy))).toEqual(['inst-f']);
        // Taken back whole: memory stays as it was.
        expect(h.calls.filter((c) => c.startsWith('runners:'))).toEqual([]);
      });

      // verify84 #74: a refused move has no pairs to reload — a take-back that failed left records
      // under the engine's name that memory listed under the old one.
      it('#74 a refused move whose join could not be taken back reloads both names from disk', async () => {
        instance(engine, 'inst-e');
        instance(legacy, 'inst-f');
        const h = harness();
        h.state.nested = [{ projectSlug: engine, projectPath: inner }];
        runnerTool(h);
        h.deps.joinRunnerRecords = (f, i) => {
          joinRunnerRecords(f, i, runners);
          return () => {
            throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          };
        };
        h.state.freeBytes = 1;
        const s = new ProjectRelocationService(h.deps);
        expect(await s.apply(FROM_SLUG, { to: TO })).toMatchObject({ started: false, rejected: 'blocked' });
        expect(fs.readdirSync(path.join(runners, engine)).sort()).toEqual(['inst-e', 'inst-f']);
        for (const slug of [legacy, engine]) {
          expect(h.calls.indexOf(`runners:unload:${slug}`)).toBeGreaterThanOrEqual(0);
          expect(h.calls.indexOf(`runners:unload:${slug}`)).toBeLessThan(h.calls.indexOf(`runners:reload:${slug}`));
        }
        // The window is left after the reload, and the next move may start.
        expect(relocationGate.isActive()).toBe(false);
      });
    });
  });
});

// RU-09.1.1 v2 verify81 new-B: Hammoc's own sentences in the tool's wording name record folders as
// this platform writes paths — not with a separator fixed to Windows'.
describe('RU-09.1.1 v2 verify81 new-B — record folders named with the platform separator', () => {
  it('a slug-named record in the way of an undo', () => {
    const join = vi.spyOn(path, 'join').mockImplementation(path.posix.join);
    try {
      expect(slugRecordConflict('HAMMOC_LOCAL_DISABLED_CONFLICT', ['.claude', 'local-disabled'], 'old', 'new').message)
        .toBe('.claude/local-disabled/new already exists; left .claude/local-disabled/old in place.');
      expect(slugRecordConflict('HAMMOC_RUNNER_DIR_CONFLICT', ['script-runner'], 'old', 'new').message)
        .toBe('script-runner/new already exists; left script-runner/old in place.');
    } finally {
      join.mockRestore();
    }
  });
});

// RU-09.1.1 v2 #80 (verify88 new-A): deleting the project an unfinished move splits closes that
// move — its notice, the hold on both its names and the backup refusal used to stay for good.
describe('RU-09.1.1 v2 #80 — a deleted project closes its unfinished moves', () => {
  const IN_SLUG = 'in-slug';
  const IN_TO_SLUG = 'in-to-slug';
  const OTHER = path.join(tmp, 'other');
  const OTHER_TO = path.join(tmp, 'moved', 'other2');
  const journalFile = (id: string) => path.join(tmp, '.agent-repo-move', 'journal', id, 'journal.json');
  const ids = ['u80', 'f80', 'n80', 'o80'];
  function journal(id: string, body: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(journalFile(id)), { recursive: true });
    fs.writeFileSync(journalFile(id), JSON.stringify({
      status: 'undo-incomplete',
      meta: { from: FROM, to: TO, slug: { from: FROM_SLUG, to: TO_SLUG }, mapping: { slugPairs: [{ from: FROM_SLUG, to: TO_SLUG }, { from: IN_SLUG, to: IN_TO_SLUG }] } },
      entries: [],
      ...body,
    }));
  }
  const closedAt = (id: string) => (JSON.parse(fs.readFileSync(journalFile(id), 'utf-8')) as { hammocClosedAt?: string }).hammocClosedAt;
  afterEach(() => {
    for (const id of ids) fs.rmSync(path.dirname(journalFile(id)), { recursive: true, force: true });
    resetForgottenMoveSettlesForTests();
  });

  function setup(listed: (slug: string) => boolean) {
    journal('u80', {});
    // Its backup gone and its steps unreadable (E18 ⑤): Hammoc cannot settle it — a person had to.
    journal('f80', { backupForgotten: true, entries: 'not-steps' });
    journal('o80', { meta: { from: OTHER, to: OTHER_TO, slug: { from: 'other-a', to: 'other-b' } } });
    const h = harness();
    h.tool.listMoves.mockResolvedValue([
      summary({ id: 'u80', status: 'undo-incomplete' }),
      summary({ id: 'f80', status: 'undo-incomplete', backupForgotten: true, undoable: false }),
      summary({ id: 'o80', status: 'undo-incomplete', from: OTHER, to: OTHER_TO, slug: { from: 'other-a', to: 'other-b' } }),
    ]);
    h.deps.canonicalSlug = async (slug) => (listed(slug) ? slug : null);
    return { h, s: new ProjectRelocationService(h.deps) };
  }

  it('its notice, the hold on both names and the backup refusal go — another project\'s move stays', async () => {
    const { s } = setup(() => false); // the project was deleted: neither end is listed
    await s.detectUnfinishedOnBoot();
    expect((await s.list({ state: 'unfinished' })).map((r) => r.journalId).sort()).toEqual(['f80', 'o80', 'u80']);
    expect([relocationGate.isUnfinishedSlug(FROM_SLUG), relocationGate.isUnfinishedSlug(TO_SLUG)]).toEqual([true, true]);

    await s.closeUnfinishedOf([TO_SLUG, FROM_SLUG]);

    expect((await s.list({ state: 'unfinished' })).map((r) => r.journalId)).toEqual(['o80']);
    expect([relocationGate.isUnfinishedSlug(FROM_SLUG), relocationGate.isUnfinishedSlug(TO_SLUG), relocationGate.isUnfinishedSlug(IN_SLUG)]).toEqual([false, false, false]);
    expect(relocationGate.isUnfinishedSlug('other-a')).toBe(true);
    expect(typeof closedAt('u80')).toBe('string');
    expect(typeof closedAt('f80')).toBe('string');
    expect(closedAt('o80')).toBeUndefined();
    // A new project at the same path is not deferred or refused over the closed move.
    expect(s.stateBlockers([FROM_SLUG, TO_SLUG]).filter((b) => b.reason === 'unfinished-relocation')).toEqual([]);
  });

  it('a move an end of which is still a listed project stays', async () => {
    const { s } = setup((slug) => slug === FROM_SLUG);
    await s.detectUnfinishedOnBoot();
    await s.closeUnfinishedOf([TO_SLUG]);
    expect((await s.list({ state: 'unfinished' })).map((r) => r.journalId).sort()).toEqual(['f80', 'o80', 'u80']);
    expect(closedAt('u80')).toBeUndefined();
  });

  it('verify89 new-D: a move whose project inside, taken along, is still listed stays — the hold on its names too', async () => {
    const { s } = setup((slug) => slug === IN_TO_SLUG); // the outer project deleted, the inner one still listed
    await s.detectUnfinishedOnBoot();
    await s.closeUnfinishedOf([TO_SLUG, FROM_SLUG]);
    expect((await s.list({ state: 'unfinished' })).map((r) => r.journalId).sort()).toEqual(['f80', 'o80', 'u80']);
    expect(closedAt('u80')).toBeUndefined();
    expect([relocationGate.isUnfinishedSlug(IN_SLUG), relocationGate.isUnfinishedSlug(IN_TO_SLUG)]).toEqual([true, true]);
  });

  it('verify90 new-E: the unfinished list carries the names the close judges by — a record folder with no card among them', async () => {
    // An undo the old place blocked puts the records back under the old names, but the folder
    // taken along inside stays at the new place: Inner keeps its record folder with no card. The
    // close counts it as listed; the delete dialog reads the same judgement off the list.
    const listedNow = new Set([FROM_SLUG, IN_SLUG]);
    const { s } = setup((slug) => listedNow.has(slug));
    await s.detectUnfinishedOnBoot();
    const listed = async () => (await s.list({ state: 'unfinished' })).find((r) => r.journalId === 'u80')?.listedSlugs;
    expect((await listed())?.slice().sort()).toEqual([FROM_SLUG, IN_SLUG].sort());

    // The outer project deleted: its record folder goes, and Inner's keeps the move.
    listedNow.delete(FROM_SLUG);
    expect(await listed()).toEqual([IN_SLUG]);
    await s.closeUnfinishedOf([FROM_SLUG, TO_SLUG]);
    expect(closedAt('u80')).toBeUndefined();

    // Spelled as the list spells it — the record folder's own name, not the journal's.
    const spelled = setup((slug) => slug === IN_SLUG);
    spelled.h.deps.canonicalSlug = async (slug) => (slug === IN_SLUG ? IN_SLUG.toUpperCase() : null);
    expect((await spelled.s.list({ state: 'unfinished' })).find((r) => r.journalId === 'u80')?.listedSlugs).toEqual([IN_SLUG.toUpperCase()]);

    // With Inner's record folder gone too, nothing is listed and the close closes it.
    listedNow.clear();
    expect(await listed()).toEqual([]);
    await s.closeUnfinishedOf([FROM_SLUG, TO_SLUG]);
    expect(typeof closedAt('u80')).toBe('string');
  });

  it('a move that only took the deleted project along inside is the moving project\'s to finish — it stays', async () => {
    const { s } = setup(() => false);
    await s.detectUnfinishedOnBoot();
    await s.closeUnfinishedOf([IN_SLUG, IN_TO_SLUG]);
    expect((await s.list({ state: 'unfinished' })).map((r) => r.journalId).sort()).toEqual(['f80', 'o80', 'u80']);
    expect(relocationGate.isUnfinishedSlug(IN_SLUG)).toBe(true);
  });
});
