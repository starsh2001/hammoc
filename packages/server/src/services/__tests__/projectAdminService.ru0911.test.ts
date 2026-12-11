/**
 * RU-09.1.1 v2 #31 — a project delete leaves none of what its sessions kept outside the record
 * folder: the home-folder records under each session id (chain failures, last turn error,
 * engine-fallback moves) and each Codex session's rollout — the same a session delete removes.
 * Sessions known from the index, from transcripts with no index entry, and from a parked
 * codex record all count; another project's sessions and a refused delete keep everything.
 * The project's MCP-call log (`~/.hammoc/observability/<slug>.jsonl`) goes too, in both branches.
 *
 * Real services on real files under the suite's sandboxed home (vitest.setup.ts); the socket
 * handler, the runner hub and the MCP service are stubbed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const live = vi.hoisted(() => ({ runs: 0 }));

vi.mock('../../handlers/websocket.js', () => ({
  stopProjectConversations: vi.fn(async () => ({ stoppedTurns: 0, closedEngines: 0 })),
  broadcastProjectListChange: vi.fn(),
  broadcastProjectSettingsChange: vi.fn(),
  evictResidentEngine: vi.fn(async () => {}),
  broadcastSessionsRead: vi.fn(),
  getIO: vi.fn(() => { throw new Error('no socket server'); }),
  triggerDashboardStatusChange: vi.fn(),
  notifyRepresentativeSummaryChanged: vi.fn(),
  clearSessionUnread: vi.fn(async () => false),
  forgetChainFailures: vi.fn(async (id: string) => {
    const { projectService } = await import('../projectService.js');
    await projectService.writeChainFailures(id, []);
  }),
}));
vi.mock('../ptyService.js', () => ({ ptyService: { closeProjectSessions: vi.fn(async () => 0) } }));
vi.mock('../scriptRunnerHubService.js', () => ({
  scriptRunnerHub: { liveRunCount: vi.fn(() => live.runs), deleteProjectRecords: vi.fn(() => true) },
}));
vi.mock('../hammocMcpService.js', () => ({ hammocMcpService: { refreshToolVisibility: vi.fn() } }));

import { deleteProjectWithRecords } from '../projectAdminService.js';
import { projectService } from '../projectService.js';
import { SessionService, sessionService } from '../sessionService.js';
import { observabilityService } from '../observabilityService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

const CLAUDE = '11111111-1111-4111-8111-111111111111';
const CODEX = '22222222-2222-4222-8222-222222222222'; // index entry with its rollout path
const CODEX_SEARCHED = '33333333-3333-4333-8333-333333333333'; // index entry, rollout found by search
const LOOSE = '44444444-4444-4444-8444-444444444444'; // transcript with no index entry
const PARKED = '55555555-5555-4555-8555-555555555555'; // codex record whose index write never landed
const OTHER = '66666666-6666-4666-8666-666666666666'; // a session of another project
const ALL = [CLAUDE, CODEX, CODEX_SEARCHED, LOOSE, PARKED];

const savedOverride = process.env.HAMMOC_HOME_OVERRIDE;
const home = () => os.homedir();
const exists = (p: string) => fs.access(p).then(() => true, () => false);
const homeRecords = (id: string) => [
  path.join(home(), '.hammoc', 'chain-failures', `${id}.json`),
  path.join(home(), '.hammoc', 'last-turn-errors', `${id}.json`),
  path.join(home(), '.hammoc', 'session-handoffs', `${id}.json`),
];
const rollout = (id: string) => path.join(home(), '.codex', 'sessions', '2026', '11', '05', `rollout-2026-11-05T00-00-00-${id}.jsonl`);
const obsLog = (s: string) => path.join(home(), '.hammoc', 'observability', `${s}.jsonl`);
const pending = () => (SessionService as unknown as { pendingCodexEntries: Map<string, unknown> }).pendingCodexEntries;
const parkKey = (slug: string, id: string) => (sessionService as unknown as { codexParkKey(s: string, i: string): string }).codexParkKey(slug, id);

let projectDir: string;
let slug: string;
let claudeDir: string;
let otherDir: string;
let otherSlug: string;
let otherClaudeDir: string;

async function seedHomeRecords(id: string): Promise<void> {
  await projectService.writeChainFailures(id, [{ id: 'c1', content: 'secret prompt', createdAt: 1, status: 'failed' } as never]);
  for (const dir of ['last-turn-errors', 'session-handoffs']) await fs.mkdir(path.join(home(), '.hammoc', dir), { recursive: true });
  await fs.writeFile(homeRecords(id)[1], JSON.stringify({ subtype: 'error', result: 'boom' }));
  await fs.writeFile(homeRecords(id)[2], '[]');
}

async function seedProject(dir: string, entries: unknown[], transcripts: string[]): Promise<string> {
  const cDir = path.join(home(), '.claude', 'projects', encodeClaudeProjectSlug(dir));
  await fs.mkdir(cDir, { recursive: true });
  await fs.writeFile(path.join(cDir, 'sessions-index.json'), JSON.stringify({ version: 1, originalPath: dir, entries }));
  for (const id of transcripts) {
    await fs.writeFile(path.join(cDir, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd: dir, message: { role: 'user', content: 'hi' } }) + '\n');
  }
  return cDir;
}

beforeAll(() => {
  process.env.HAMMOC_HOME_OVERRIDE = os.homedir();
});
afterAll(() => {
  if (savedOverride === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = savedOverride;
});

beforeEach(async () => {
  live.runs = 0;
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ru0911-del-'));
  otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ru0911-keep-'));
  slug = encodeClaudeProjectSlug(projectDir);
  otherSlug = encodeClaudeProjectSlug(otherDir);
  await fs.mkdir(path.dirname(rollout(CODEX)), { recursive: true });
  for (const id of [CODEX, CODEX_SEARCHED, PARKED, OTHER]) await fs.writeFile(rollout(id), '{}\n');
  claudeDir = await seedProject(projectDir, [
    { sessionId: CLAUDE },
    { sessionId: CODEX, provider: 'codex', codexRolloutPath: rollout(CODEX) },
    { sessionId: CODEX_SEARCHED, provider: 'codex' },
  ], [CLAUDE, LOOSE]);
  otherClaudeDir = await seedProject(otherDir, [{ sessionId: OTHER, provider: 'codex', codexRolloutPath: rollout(OTHER) }], []);
  pending().set(parkKey(slug, PARKED), { sessionId: PARKED, provider: 'codex' });
  for (const id of [...ALL, OTHER]) await seedHomeRecords(id);
  for (const [s, id] of [[slug, CLAUDE], [otherSlug, OTHER]] as const) {
    await observabilityService.recordCall({
      id: `call-${id}`, projectSlug: s, sessionId: id, serverName: 'hammoc', toolName: 'mcp__hammoc__x',
      startedAt: Date.now(), durationMs: 1, argBytes: 1, resultBytes: 1, success: true,
    });
  }
});
afterEach(async () => {
  pending().delete(parkKey(slug, PARKED));
  for (const dir of [projectDir, otherDir, claudeDir, otherClaudeDir]) await fs.rm(dir, { recursive: true, force: true });
  for (const id of [...ALL, OTHER]) {
    for (const p of homeRecords(id)) await fs.rm(p, { force: true });
    await fs.rm(rollout(id), { force: true });
  }
  for (const s of [slug, otherSlug]) await fs.rm(obsLog(s), { force: true });
});

describe('RU-09.1.1 v2 #31 — a project delete removes what its sessions left outside the record folder', () => {
  it('unregister-only delete: every session\'s home records and Codex rollouts go; another project\'s stay', async () => {
    expect(await deleteProjectWithRecords(slug, false)).toMatchObject({ ok: true });
    expect(await exists(claudeDir)).toBe(false);
    for (const id of ALL) for (const p of homeRecords(id)) expect(await exists(p), p).toBe(false);
    for (const id of [CODEX, CODEX_SEARCHED, PARKED]) expect(await exists(rollout(id)), id).toBe(false);
    expect(pending().has(parkKey(slug, PARKED))).toBe(false);
    for (const p of homeRecords(OTHER)) expect(await exists(p), p).toBe(true);
    expect(await exists(rollout(OTHER))).toBe(true);
    expect(await exists(obsLog(slug))).toBe(false);
    expect(await exists(obsLog(otherSlug))).toBe(true);
    // The next project of the slug (the same path registered again) starts with an empty log.
    expect((await observabilityService.query(slug)).timeline).toEqual([]);
    // The project's own files are not touched by an unregister (only the unread marks of its
    // deleted conversations go — RU-05.2 v2 #18).
    expect(await exists(projectDir)).toBe(true);
  });

  it('delete with files: the same', async () => {
    expect(await deleteProjectWithRecords(slug, true)).toMatchObject({ ok: true });
    expect(await exists(projectDir)).toBe(false);
    for (const id of ALL) for (const p of homeRecords(id)) expect(await exists(p), p).toBe(false);
    for (const id of [CODEX, CODEX_SEARCHED, PARKED]) expect(await exists(rollout(id)), id).toBe(false);
    expect(await exists(obsLog(slug))).toBe(false);
    expect(await exists(obsLog(otherSlug))).toBe(true);
  });

  it('a refused delete (live run, no such project) removes nothing', async () => {
    live.runs = 1;
    expect(await deleteProjectWithRecords(slug, false)).toEqual({ ok: false, reason: 'runner-active' });
    live.runs = 0;
    expect(await deleteProjectWithRecords('-no-such-project', false)).toEqual({ ok: false, reason: 'not-found' });
    for (const id of ALL) for (const p of homeRecords(id)) expect(await exists(p), p).toBe(true);
    for (const id of [CODEX, CODEX_SEARCHED, PARKED]) expect(await exists(rollout(id)), id).toBe(true);
    expect(pending().has(parkKey(slug, PARKED))).toBe(true);
    expect(await exists(obsLog(slug))).toBe(true);
  });
});
