/**
 * RU-09.1.2 v2 #30 — a deleted session leaves none of the records Hammoc keeps under its id:
 * the single delete, the batch delete (screen and MCP) and the empty-session cleanup all go
 * through the tidy core, which drops the chain failures, last turn error, engine-fallback
 * moves, prompt history, name, pin, dashboard origin, permission memory (and its guarded
 * baseline entry), unread detail and rewind marker of the sessions it actually deleted —
 * and nothing of the sessions it kept or failed to delete.
 *
 * Real services on real files under the suite's sandboxed home (vitest.setup.ts); only the
 * socket handler is stubbed (its failure-file lock has its own test).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('../../handlers/websocket.js', () => ({
  evictResidentEngine: vi.fn(async () => {}),
  broadcastSessionsRead: vi.fn(),
  getIO: vi.fn(() => { throw new Error('no socket server'); }),
  triggerDashboardStatusChange: vi.fn(),
  closeDeletedSessionViews: vi.fn(),
  forgetChainFailures: vi.fn(async (id: string) => {
    const { projectService } = await import('../projectService.js');
    await projectService.writeChainFailures(id, []);
  }),
}));

import {
  cleanupPhantomSessionsWithCleanup,
  deleteSessionWithCleanup,
  deleteSessionsWithCleanup,
} from '../sessionTidyService.js';
import { projectService } from '../projectService.js';
import { encodeClaudeProjectSlug } from '../../utils/claudeProjectSlug.js';

const GONE = '11111111-1111-4111-8111-111111111111';
const KEPT = '22222222-2222-4222-8222-222222222222';
const MISSING = '33333333-3333-4333-8333-333333333333'; // listed, but its transcript is not there
const BROKEN = '44444444-4444-4444-8444-444444444444'; // its transcript cannot be removed

let projectDir: string;
let slug: string;
let claudeProjectDir: string;
const savedOverride = process.env.HAMMOC_HOME_OVERRIDE;

const home = () => os.homedir();
const exists = (p: string) => fs.access(p).then(() => true, () => false);
const readJson = async (p: string) => JSON.parse(await fs.readFile(p, 'utf-8'));
const hammoc = (...p: string[]) => path.join(projectDir, '.hammoc', ...p);

const sidecars = (id: string) => [
  path.join(home(), '.hammoc', 'chain-failures', `${id}.json`),
  path.join(home(), '.hammoc', 'last-turn-errors', `${id}.json`),
  path.join(home(), '.hammoc', 'session-handoffs', `${id}.json`),
  path.join(home(), '.hammoc', 'stopped-turns', `${id}.json`),
  hammoc('prompt-history', `${id}.json`),
];

async function seedSession(id: string, opts: { transcript?: 'conversation' | 'phantom' | 'none' } = {}): Promise<void> {
  const transcript = opts.transcript ?? 'conversation';
  if (transcript !== 'none') {
    const line = transcript === 'conversation'
      ? { type: 'user', cwd: projectDir, message: { role: 'user', content: 'hi' } }
      : { type: 'file-history-snapshot' };
    await fs.writeFile(path.join(claudeProjectDir, `${id}.jsonl`), JSON.stringify(line) + '\n');
  }
  await fs.writeFile(path.join(claudeProjectDir, `${id}.rewind-dirty`), '');
  await fs.mkdir(path.join(claudeProjectDir, 'images', id), { recursive: true });
  await fs.writeFile(path.join(claudeProjectDir, 'images', id, 'a.png'), 'png');

  await projectService.writeChainFailures(id, [{ id: 'c1', content: 'secret prompt', createdAt: 1, status: 'failed' } as never]);
  for (const dir of ['last-turn-errors', 'session-handoffs', 'stopped-turns']) {
    await fs.mkdir(path.join(home(), '.hammoc', dir), { recursive: true });
  }
  await fs.writeFile(path.join(home(), '.hammoc', 'last-turn-errors', `${id}.json`), JSON.stringify({ subtype: 'error', result: 'boom' }));
  await fs.writeFile(path.join(home(), '.hammoc', 'session-handoffs', `${id}.json`), '[]');
  await fs.writeFile(path.join(home(), '.hammoc', 'stopped-turns', `${id}.json`), '[]');
  await projectService.writePromptHistory(projectDir, id, { history: ['secret prompt'] } as never);
  await projectService.updateSessionNameByPath(projectDir, id, `name ${id}`);
  await projectService.updateSessionPin(slug, id, true);
  await projectService.recordSessionOrigin(slug, id, 'develop-story');
  await projectService.updateSessionPermission(projectDir, id, 'plan');
  await projectService.setSessionUnread(slug, id, true, { endedAt: 1, outcome: 'completed', source: 'person' } as never);
}

async function expectForgotten(id: string): Promise<void> {
  for (const p of sidecars(id)) expect(await exists(p), p).toBe(false);
  expect(await exists(path.join(claudeProjectDir, `${id}.rewind-dirty`))).toBe(false);
  expect(await exists(path.join(claudeProjectDir, 'images', id))).toBe(false);
  expect(await readJson(hammoc('session-names.json'))).not.toHaveProperty(id);
  expect(await readJson(hammoc('pinned-sessions.json'))).not.toContain(id);
  expect(await readJson(hammoc('session-origins.json'))).not.toHaveProperty(id);
  expect(await readJson(hammoc('session-permissions.json'))).not.toHaveProperty(id);
  expect(await readJson(hammoc('unread-details.json'))).not.toHaveProperty(id);
  expect(await projectService.readUnreadSessions(projectDir)).not.toContain(id);
  // The removal is Hammoc's own write: it is not judged as a change made outside Hammoc.
  expect((await projectService.getSessionPermissionExternalChange(slug, id)).pending).toBeNull();
}

async function expectKept(id: string): Promise<void> {
  for (const p of sidecars(id)) expect(await exists(p), p).toBe(true);
  expect(await readJson(hammoc('session-names.json'))).toHaveProperty(id);
  expect(await readJson(hammoc('pinned-sessions.json'))).toContain(id);
  expect(await readJson(hammoc('session-origins.json'))).toHaveProperty(id);
  expect(await projectService.readSessionPermissions(projectDir)).toHaveProperty(id, 'plan');
  expect(await readJson(hammoc('unread-details.json'))).toHaveProperty(id);
  expect((await projectService.getSessionPermissionExternalChange(slug, id)).pending).toBeNull();
}

beforeAll(() => {
  process.env.HAMMOC_HOME_OVERRIDE = os.homedir();
});
afterAll(() => {
  if (savedOverride === undefined) delete process.env.HAMMOC_HOME_OVERRIDE;
  else process.env.HAMMOC_HOME_OVERRIDE = savedOverride;
});

beforeEach(async () => {
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ru0912-tidy-'));
  slug = encodeClaudeProjectSlug(projectDir);
  claudeProjectDir = path.join(home(), '.claude', 'projects', slug);
  await fs.mkdir(claudeProjectDir, { recursive: true });
  await fs.writeFile(
    path.join(claudeProjectDir, 'sessions-index.json'),
    JSON.stringify({ version: 1, originalPath: projectDir, entries: [] }),
  );
});
afterEach(async () => {
  await fs.rm(projectDir, { recursive: true, force: true });
  await fs.rm(claudeProjectDir, { recursive: true, force: true });
  for (const id of [GONE, KEPT, MISSING, BROKEN]) for (const p of sidecars(id).slice(0, 4)) await fs.rm(p, { force: true });
});

describe('a deleted session leaves no Hammoc records (RU-09.1.2 v2 #30)', () => {
  it('single delete', async () => {
    await seedSession(GONE);
    await seedSession(KEPT);
    await deleteSessionWithCleanup(slug, GONE);
    await expectForgotten(GONE);
    await expectKept(KEPT);
  });

  it('batch delete — only the sessions actually deleted', async () => {
    await seedSession(GONE);
    await seedSession(KEPT);
    await seedSession(BROKEN, { transcript: 'none' });
    await fs.mkdir(path.join(claudeProjectDir, `${BROKEN}.jsonl`)); // its transcript cannot be unlinked
    const result = await deleteSessionsWithCleanup(slug, [GONE, BROKEN]);
    expect(result).toEqual({ deleted: 1, failed: 1 });
    await expectForgotten(GONE);
    await expectKept(BROKEN); // its delete failed — it is still there, with its records
    await expectKept(KEPT);
  });

  // RU-09.1.2 v2 #42: a session the list shows before its transcript exists has nothing on
  // disk to unlink — its delete succeeds and takes the records already kept under its id.
  it.each(['single', 'batch'])('%s delete of a session whose transcript does not exist yet', async (mode) => {
    await seedSession(MISSING, { transcript: 'none' });
    await seedSession(KEPT);
    if (mode === 'single') await deleteSessionWithCleanup(slug, MISSING);
    else expect(await deleteSessionsWithCleanup(slug, [MISSING])).toEqual({ deleted: 1, failed: 0 });
    await expectForgotten(MISSING);
    await expectKept(KEPT);
  });

  it('empty-session cleanup', async () => {
    await seedSession(GONE, { transcript: 'phantom' });
    await seedSession(KEPT);
    expect(await cleanupPhantomSessionsWithCleanup(slug)).toBe(1);
    expect(await exists(path.join(claudeProjectDir, `${GONE}.jsonl`))).toBe(false);
    await expectForgotten(GONE);
    await expectKept(KEPT);
  });
});
