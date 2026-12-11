/**
 * RU-09.1.2 v2 #54 — the session service reads Codex rollouts from the home every Codex
 * Hammoc spawns writes to: CODEX_HOME when set, else ~/.codex. A fixed ~/.codex/sessions
 * left history, search, export, the runner's answer harvest and the backup empty on a
 * server run with CODEX_HOME set.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import { mkdirSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const deleteThreads = vi.hoisted(() =>
  vi.fn(async (ids: readonly string[]) => ({ deleted: new Set(ids), stillReferenced: new Set<string>() })),
);
vi.mock('../codexCliService.js', () => ({ codexCliService: { deleteThreads } }));

import { SessionService } from '../sessionService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROLLOUT_FIXTURE = path.join(__dirname, 'fixtures', 'codex', 'rollout-snippet.jsonl');
const THREAD_ID = '019f5a56-47ac-7743-8d4d-bd5bf4874e0a';
const SLUG = 'D-test-project';

let tmpRoot: string;
let homeDir: string;
let codexHome: string;
let projectsDir: string;
const savedCodexHome = process.env.CODEX_HOME;

function writeCodexIndexEntry(): void {
  const dir = path.join(projectsDir, SLUG);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'sessions-index.json'), JSON.stringify({
    version: 1,
    entries: [{ sessionId: THREAD_ID, firstPrompt: 'x', messageCount: 2, created: '2026-12-11T00:00:00Z', modified: '2026-12-11T00:00:00Z', provider: 'codex' }],
  }));
}

function installRollout(home: string): string {
  const dayDir = path.join(home, 'sessions', '2026', '12', '11');
  mkdirSync(dayDir, { recursive: true });
  const target = path.join(dayDir, `rollout-2026-12-11T00-00-00-${THREAD_ID}.jsonl`);
  writeFileSync(target, readFileSync(ROLLOUT_FIXTURE, 'utf8'));
  return target;
}

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'hammoc-codex-home-'));
  homeDir = path.join(tmpRoot, 'home');
  codexHome = path.join(tmpRoot, 'codex-alt');
  projectsDir = path.join(tmpRoot, 'claude-projects');
  mkdirSync(path.join(homeDir, '.codex', 'sessions'), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
  process.env.CODEX_HOME = codexHome;
  deleteThreads.mockClear();
});

afterEach(async () => {
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  vi.restoreAllMocks();
  const { codexRolloutCache } = await import('../codexRolloutCache.js');
  await codexRolloutCache.settlePersists();
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe('Codex rollout store follows CODEX_HOME (RU-09.1.2 v2 #54)', () => {
  it('locates the rollout under $CODEX_HOME/sessions, not ~/.codex/sessions', async () => {
    const rolloutPath = installRollout(codexHome);
    writeCodexIndexEntry();
    const service = new SessionService({ claudeProjectsDir: projectsDir });

    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBe(rolloutPath);
  });

  it('serves the conversation history from that rollout', async () => {
    installRollout(codexHome);
    writeCodexIndexEntry();
    const service = new SessionService({ claudeProjectsDir: projectsDir });

    const result = await service.getSessionMessages(SLUG, THREAD_ID, { limit: 100, offset: 0 });
    expect(result).not.toBeNull();
    expect(result!.messages.length).toBeGreaterThan(0);
  });

  it('resolves the home per read — a CODEX_HOME change after construction is followed', async () => {
    const service = new SessionService({ claudeProjectsDir: projectsDir });
    const later = path.join(tmpRoot, 'codex-later');
    const rolloutPath = installRollout(later);
    writeCodexIndexEntry();
    process.env.CODEX_HOME = later;

    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBe(rolloutPath);
  });

  it('falls back to ~/.codex/sessions when CODEX_HOME is unset', async () => {
    delete process.env.CODEX_HOME;
    const rolloutPath = installRollout(path.join(homeDir, '.codex'));
    writeCodexIndexEntry();
    const service = new SessionService({ claudeProjectsDir: projectsDir });

    expect(await service.getCodexRolloutPath(SLUG, THREAD_ID)).toBe(rolloutPath);
  });

  it('keeps the engine deleter on for the resolved default store', async () => {
    installRollout(codexHome);
    writeCodexIndexEntry();
    const service = new SessionService({ claudeProjectsDir: projectsDir });

    await service.deleteSession(SLUG, THREAD_ID);

    expect(deleteThreads).toHaveBeenCalledWith([THREAD_ID]);
  });
});
