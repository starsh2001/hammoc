/**
 * RU-13.1 v2 verify10 new-A — PATCH /api/preferences saves only known keys (owner Q38 ⓐ).
 *
 * The route used to hand the whole body to the save, which merges every key it is given: a
 * typo (`representativeName`), a key an older version used, an array body's indexes and a
 * `__proto__` key all landed in preferences.json (or the merged object) and came back in the
 * response as if saved. Unknown keys are now ignored whatever their value, named in the
 * response's `ignoredKeys`, and keys already in the file stay. The backup restore path calls the
 * apply service directly and still replays every key.
 *
 * Runs the real preferences service inside a per-test temp home (HAMMOC_HOME_OVERRIDE).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import express from 'express';

vi.mock('../../services/representativeService.js', () => ({
  representativeService: { refreshIdentity: vi.fn(async () => undefined) },
}));
vi.mock('../../services/diskSpaceMonitor.js', () => ({ diskSpaceMonitor: { checkNow: vi.fn() } }));
vi.mock('../../services/notificationService.js', () => ({ notificationService: { reload: vi.fn() } }));
vi.mock('../../services/webPushService.js', () => ({ webPushService: {} }));
vi.mock('../../middleware/i18n.js', () => ({ invalidateI18nCache: vi.fn() }));
vi.mock('../../services/workspaceContext.js', () => ({
  SECTION_COMMON: 'common-section',
  SECTION_SDK: 'sdk-section',
  SECTION_CLI: 'cli-section',
  SECTION_BMAD: 'bmad-section',
  SECTION_CODEX_IDENTITY: 'codex-identity-section',
  SECTION_CODEX_QUESTIONS: 'codex-questions-section',
  TEMPLATE_VARIABLES: [],
}));
vi.mock('../../handlers/websocket.js', () => ({ broadcastPreferencesChange: vi.fn(), refreshChainCap: vi.fn() }));
vi.mock('../../services/hammocMcpService.js', () => ({ hammocMcpService: { refreshToolVisibility: vi.fn() } }));

import preferencesRoutes from '../preferences.js';
import { applyPreferencesPatch } from '../../services/preferencesApplyService.js';
import { broadcastPreferencesChange } from '../../handlers/websocket.js';
import type { UserPreferences } from '@hammoc/shared';

describe('PATCH /api/preferences — unknown keys (RU-13.1 v2 verify10 new-A)', () => {
  let tmpHome: string;
  let app: express.Application;
  const prefsPath = () => path.join(tmpHome, '.hammoc', 'preferences.json');
  const readFile = async () => JSON.parse(await fs.readFile(prefsPath(), 'utf-8')) as Record<string, unknown>;
  const seedFile = async (body: Record<string, unknown>) => {
    await fs.mkdir(path.dirname(prefsPath()), { recursive: true });
    await fs.writeFile(prefsPath(), JSON.stringify(body, null, 2), 'utf-8');
  };
  const patch = (body: unknown) => request(app).patch('/api/preferences').set('Content-Type', 'application/json')
    .send(typeof body === 'string' ? body : JSON.stringify(body));

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'prefs-route-home-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    await seedFile({ theme: 'dark', assistantName: 'Hami' });
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api/preferences', preferencesRoutes);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  it('saves the known key, drops the typo and names it in the response', async () => {
    const res = await patch({ representativeName: 'x', assistantName: 'Mia' });
    expect(res.status).toBe(200);
    expect(res.body.assistantName).toBe('Mia');
    expect(res.body).not.toHaveProperty('representativeName');
    expect(res.body.ignoredKeys).toEqual(['representativeName']);
    const file = await readFile();
    expect(file.assistantName).toBe('Mia');
    expect(file).not.toHaveProperty('representativeName');
    expect(vi.mocked(broadcastPreferencesChange).mock.calls.at(-1)?.[0]).not.toHaveProperty('representativeName');
  });

  it('leaves the file as it was when only unknown keys come (an older version\'s keys)', async () => {
    const before = await readFile();
    const res = await patch({ allowedReadPaths: ['/tmp'], enableQueueCheckpointing: true });
    expect(res.status).toBe(200);
    expect(res.body.ignoredKeys).toEqual(['allowedReadPaths', 'enableQueueCheckpointing']);
    expect(await readFile()).toEqual(before);
  });

  it('keeps an unknown key already in the file — a save does not remove it, nor does its null', async () => {
    await seedFile({ theme: 'dark', futureKey: 'kept' });
    expect((await patch({ theme: 'light' })).status).toBe(200);
    expect((await readFile()).futureKey).toBe('kept');
    const res = await patch({ futureKey: null });
    expect(res.status).toBe(200);
    expect(res.body.ignoredKeys).toEqual(['futureKey']);
    expect(await readFile()).toEqual({ theme: 'light', futureKey: 'kept' });
  });

  it('still clears a known underscore key with null (the migration banner dismissal)', async () => {
    await seedFile({ theme: 'dark', _systemPromptMigrated: true });
    const res = await patch({ _systemPromptMigrated: null });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('ignoredKeys');
    expect(await readFile()).not.toHaveProperty('_systemPromptMigrated');
  });

  it('saves nothing from an array body', async () => {
    const before = await readFile();
    const res = await patch(['a', 'b']);
    expect(res.status).toBe(200);
    expect(res.body.ignoredKeys).toEqual(['0', '1']);
    expect(await readFile()).toEqual(before);
  });

  it('ignores a __proto__ key instead of merging it into the saved object\'s prototype', async () => {
    const res = await patch('{"__proto__":{"assistantName":"Evil"},"theme":"light"}');
    expect(res.status).toBe(200);
    expect(res.body.ignoredKeys).toEqual(['__proto__']);
    const saved = vi.mocked(broadcastPreferencesChange).mock.calls.at(-1)?.[0] as UserPreferences;
    expect(Object.getPrototypeOf(saved)).toBe(Object.prototype);
    expect(saved.assistantName).toBe('Hami');
    expect(await readFile()).toEqual({ theme: 'light', assistantName: 'Hami' });
  });

  it('keeps the response shape unchanged when every key is known', async () => {
    const res = await patch({ theme: 'light' });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('ignoredKeys');
  });

  it('the backup restore path (apply service called directly) still replays unknown keys', async () => {
    await applyPreferencesPatch({ theme: 'light', otherVersionKey: 1 } as Partial<UserPreferences>);
    expect((await readFile()).otherVersionKey).toBe(1);
  });
});
