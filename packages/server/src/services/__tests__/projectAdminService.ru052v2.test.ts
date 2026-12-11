/**
 * RU-05.2 v2 #18 — a project delete reaches Hami news. The news index re-reads a project only
 * when its unread files change, and a delete writes none: without being told, the deleted
 * project's unread items stayed (count, summary chip) and every read of them was refused until
 * a restart. Covered: both delete branches, a turn end that writes a mark during the delete
 * (the index re-read the project while it still existed), and the folder an unregister keeps —
 * registered again, it must not bring the deleted conversations' marks back as news.
 *
 * Real projectService on real files under the suite's sandboxed home (vitest.setup.ts) and a
 * real RepresentativeNewsService reading them; the socket handler, the runner hub and the MCP
 * service are stubbed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NewsDeps, RepresentativeNewsService as NewsServiceType, RepresentativeState } from '../representativeNewsService.js';

const hold = vi.hoisted(() => ({
  service: undefined as undefined | { forgetProject(slug: string): void },
  duringStop: undefined as undefined | (() => Promise<void>),
}));

vi.mock('../../handlers/websocket.js', () => ({
  stopProjectConversations: vi.fn(async () => {
    await hold.duringStop?.();
    return { stoppedTurns: 0, closedEngines: 0 };
  }),
  broadcastProjectListChange: vi.fn(),
  broadcastProjectSettingsChange: vi.fn(),
  evictResidentEngine: vi.fn(async () => {}),
  broadcastSessionsRead: vi.fn(),
  getIO: vi.fn(() => { throw new Error('no socket server'); }),
  triggerDashboardStatusChange: vi.fn(),
  forgetChainFailures: vi.fn(async () => {}),
  clearSessionUnread: vi.fn(async () => false),
  notifyRepresentativeSummaryChanged: vi.fn(),
}));
vi.mock('../ptyService.js', () => ({ ptyService: { closeProjectSessions: vi.fn(async () => 0) } }));
vi.mock('../scriptRunnerHubService.js', () => ({
  scriptRunnerHub: { liveRunCount: vi.fn(() => 0), deleteProjectRecords: vi.fn(() => true) },
}));
vi.mock('../hammocMcpService.js', () => ({ hammocMcpService: { refreshToolVisibility: vi.fn() } }));
// The module's singleton forwards to the instance under test (built on the real files below).
vi.mock('../representativeNewsService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../representativeNewsService.js')>();
  return { ...actual, representativeNewsService: { forgetProject: vi.fn((slug: string) => hold.service?.forgetProject(slug)) } };
});

import { deleteProjectWithRecords } from '../projectAdminService.js';
import { projectService, setUnreadChangeListener, type UnreadDetail } from '../projectService.js';
import { RepresentativeNewsService, representativeNewsService } from '../representativeNewsService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const mark = (endedAt: number): UnreadDetail => ({ endedAt, outcome: 'success', source: 'conversation' });

const savedOverride = process.env.HAMMOC_HOME_OVERRIDE;
const exists = (p: string) => fs.access(p).then(() => true, () => false);

let projectDir: string;
let slug: string;
let claudeDir: string;

async function seedRecords(): Promise<void> {
  await fs.mkdir(claudeDir, { recursive: true });
  await fs.writeFile(path.join(claudeDir, 'sessions-index.json'), JSON.stringify({
    version: 1, originalPath: projectDir, entries: [{ sessionId: S1 }, { sessionId: S2 }],
  }));
  for (const id of [S1, S2]) {
    await fs.writeFile(path.join(claudeDir, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd: projectDir, message: { role: 'user', content: 'hi' } }) + '\n');
  }
}

function newsOnDisk(): { service: NewsServiceType; deps: NewsDeps } {
  const deps: NewsDeps = {
    scanProjects: vi.fn(async () => ((await exists(claudeDir)) ? [{ projectSlug: slug, originalPath: projectDir }] : [])) as never,
    listRecordFolders: vi.fn(async () => ((await exists(claudeDir)) ? [slug] : [])),
    resolveProjectPath: (s) => projectService.resolveProjectPath(s),
    projectPathExists: exists,
    readUnreadSessions: (p) => projectService.readUnreadSessions(p),
    readUnreadDetails: (p) => projectService.readUnreadDetails(p),
    readSessionNames: vi.fn(async () => ({})),
    readFirstPrompts: vi.fn(async (_s: string, ids: string[]) => new Map(ids.map((id) => [id, 'p']))),
    classify: vi.fn(() => ({ runs: [], stopped: [], ended: [], conversations: [], pendings: [], unavailable: [] }) as never),
    residenceExists: vi.fn(() => false),
    readState: vi.fn(async () => ({}) as RepresentativeState),
    writeState: vi.fn(async () => undefined),
    clearConversationUnread: vi.fn(async () => false),
    notifyChanged: vi.fn(),
    readLastTurnError: vi.fn(async () => null),
    readLatestMessages: vi.fn(async () => []),
    readRunMeta: vi.fn(() => null),
    lastLog: vi.fn(() => undefined),
    interjectionNote: vi.fn(async () => ({ held: false })),
    now: vi.fn(() => Date.now()),
  };
  const service = new RepresentativeNewsService(deps);
  hold.service = service;
  setUnreadChangeListener((s) => service.invalidateProject(s));
  return { service, deps };
}

const newsSessions = async (service: NewsServiceType) => (await service.list()).items.map((i) => i.sessionId);

beforeAll(() => {
  process.env.HAMMOC_HOME_OVERRIDE = os.homedir();
});
afterAll(() => {
  if (savedOverride === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = savedOverride;
});

beforeEach(async () => {
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ru052-del-'));
  slug = encodeClaudeProjectSlug(projectDir);
  claudeDir = path.join(os.homedir(), '.claude', 'projects', slug);
  await seedRecords();
  await projectService.setSessionUnread(slug, S1, true, mark(1000));
});
afterEach(async () => {
  setUnreadChangeListener(undefined);
  hold.service = undefined;
  hold.duringStop = undefined;
  for (const dir of [projectDir, claudeDir]) await fs.rm(dir, { recursive: true, force: true });
});

describe('RU-05.2 v2 #18 — a deleted project leaves Hami news', () => {
  it('unregister only: the delete tells the news, its items go, and the kept folder loses the deleted conversations\' marks', async () => {
    const { service, deps } = newsOnDisk();
    expect(await newsSessions(service)).toEqual([S1]);
    vi.mocked(deps.notifyChanged).mockClear();

    expect(await deleteProjectWithRecords(slug, false)).toMatchObject({ ok: true });
    expect(representativeNewsService.forgetProject).toHaveBeenCalledWith(slug);
    expect(deps.notifyChanged).toHaveBeenCalled();
    expect(await newsSessions(service)).toEqual([]);

    // The folder stays; the same folder registered again brings no news of the deleted conversations.
    expect(await exists(projectDir)).toBe(true);
    expect(await projectService.readUnreadSessions(projectDir)).toEqual([]);
    expect(await projectService.readUnreadDetails(projectDir)).toEqual({});
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.writeFile(path.join(claudeDir, 'sessions-index.json'), JSON.stringify({ version: 1, originalPath: projectDir, entries: [] }));
    expect(await newsSessions(newsOnDisk().service)).toEqual([]);
  });

  it('delete with files: the delete tells the news and its items go', async () => {
    const { service, deps } = newsOnDisk();
    expect(await newsSessions(service)).toEqual([S1]);
    vi.mocked(deps.notifyChanged).mockClear();

    expect(await deleteProjectWithRecords(slug, true)).toMatchObject({ ok: true });
    expect(await exists(projectDir)).toBe(false);
    expect(deps.notifyChanged).toHaveBeenCalled();
    expect(await newsSessions(service)).toEqual([]);
  });

  it('a turn end that marks a conversation during the delete (read back into the news) is gone after it', async () => {
    const { service } = newsOnDisk();
    expect(await newsSessions(service)).toEqual([S1]);
    hold.duringStop = async () => {
      await projectService.setSessionUnread(slug, S2, true, mark(2000));
      // A screen computing now still finds the project — the signal re-read it in.
      expect((await newsSessions(service)).sort()).toEqual([S1, S2].sort());
    };

    expect(await deleteProjectWithRecords(slug, false)).toMatchObject({ ok: true });
    expect(await newsSessions(service)).toEqual([]);
    expect(await projectService.readUnreadSessions(projectDir)).toEqual([]);
  });
});
