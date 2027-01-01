/**
 * SR-C v2 #6: an in-place restore rewrites the conversation records; the in-memory history
 * of a conversation open somewhere is a parse of the old ones. A join hands out a buffer
 * as it is, so the restore must drop the idle ones (a streaming one cannot exist — the
 * restore gate refuses while a turn runs — and is never dropped).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BackupRunService } from '../backupRunService.js';
import { projectService } from '../projectService.js';
import { sessionBufferManager } from '../sessionBufferManager.js';
import { claudeConfigDir } from '../../utils/claudeConfigDir.js';

vi.mock('../../handlers/websocket.js', () => ({ getIO: () => ({ to: () => ({ emit: () => {} }), emit: () => {} }) }));

let projectsDir: string;

beforeEach(async () => {
  projectsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-buffers-'));
  vi.spyOn(projectService, 'getClaudeProjectsDir').mockReturnValue(projectsDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  sessionBufferManager.destroy('idle-session');
  sessionBufferManager.destroy('live-session');
  await fs.rm(projectsDir, { recursive: true, force: true });
});

describe('BackupRunService — session caches after an in-place restore', () => {
  it('drops the in-memory history of idle conversations so the next join reads the restored records', async () => {
    sessionBufferManager.create('idle-session');
    sessionBufferManager.setMessages('idle-session', [{ id: 'm1', type: 'user', content: 'before restore', timestamp: '' } as never]);
    sessionBufferManager.create('live-session', true);

    const svc = new BackupRunService();
    await (svc as unknown as { invalidateSessionCachesQuietly(): Promise<void> }).invalidateSessionCachesQuietly();

    expect(sessionBufferManager.get('idle-session')).toBeUndefined();
    expect(sessionBufferManager.get('live-session')).toBeDefined();
  });

  it('Story 66.2: removes every project\'s on-disk Claude copies before it returns — the Codex cache files stay', async () => {
    // The transcript cache's own records root (the sandboxed home's), as in production.
    const root = path.join(claudeConfigDir(), 'projects');
    vi.mocked(projectService.getClaudeProjectsDir).mockReturnValue(root);
    const slugs = ['restore-copies-a', 'restore-copies-b'];
    const cacheDir = (slug: string) => path.join(root, slug, 'history-cache');
    try {
      for (const slug of slugs) {
        await fs.mkdir(cacheDir(slug), { recursive: true });
        for (const name of ['s1.claude-records', 's1.claude-meta', 's1.claude-meta.tmp', 'codex-1.json']) {
          await fs.writeFile(path.join(cacheDir(slug), name), 'x');
        }
      }

      const svc = new BackupRunService();
      await (svc as unknown as { invalidateSessionCachesQuietly(): Promise<void> }).invalidateSessionCachesQuietly();

      for (const slug of slugs) expect(await fs.readdir(cacheDir(slug))).toEqual(['codex-1.json']);
    } finally {
      for (const slug of slugs) await fs.rm(path.join(root, slug), { recursive: true, force: true });
    }
  });
});
