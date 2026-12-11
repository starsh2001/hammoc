/**
 * RU-13.1 v2 verify16 new-A (verdict #47) — PATCH /api/preferences refuses a numeric setting
 * outside the range the server runs it with.
 *
 * Only the three Claude turn limits were range-checked: every other numeric key was saved as
 * given (`backgroundWatchdogMinutes: 999` → 200, echoed to the other devices and shown by the
 * settings screen as "999 min") while the server ran on the value its reader clamped to (240)
 * or fell back to (`chatTimeoutMs: 3000` → 5 min). The ranges now live in one shared table the
 * route checks against; out of range is a 400 that saves nothing from the body.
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
import { broadcastPreferencesChange } from '../../handlers/websocket.js';

describe('PATCH /api/preferences — numeric ranges (RU-13.1 v2 verify16 new-A)', () => {
  let tmpHome: string;
  let app: express.Application;
  const translations: Array<{ key: string; params?: Record<string, unknown> }> = [];
  const prefsPath = () => path.join(tmpHome, '.hammoc', 'preferences.json');
  const readFile = async () => JSON.parse(await fs.readFile(prefsPath(), 'utf-8')) as Record<string, unknown>;
  const patch = (body: unknown) => request(app).patch('/api/preferences').send(body as object);

  beforeEach(async () => {
    vi.clearAllMocks();
    translations.length = 0;
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'prefs-range-home-'));
    process.env.HAMMOC_HOME_OVERRIDE = tmpHome;
    await fs.mkdir(path.dirname(prefsPath()), { recursive: true });
    await fs.writeFile(prefsPath(), JSON.stringify({ theme: 'dark', backgroundWatchdogMinutes: 60 }, null, 2), 'utf-8');
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => {
      req.t = (key: string, params?: Record<string, unknown>) => { translations.push({ key, params }); return key; };
      req.language = 'en';
      next();
    });
    app.use('/api/preferences', preferencesRoutes);
  });

  afterEach(async () => {
    delete process.env.HAMMOC_HOME_OVERRIDE;
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  const refused: Array<[string, unknown]> = [
    ['backgroundWatchdogMinutes', 1],
    ['backgroundWatchdogMinutes', 999],
    ['backgroundWatchdogMinutes', 4.5],
    ['backgroundStaleNoticeMinutes', 0],
    ['backgroundStaleNoticeMinutes', 121],
    ['sdkIdleTimeoutMs', -1],
    ['sdkIdleTimeoutMs', 5000],
    ['sdkMaxResidentEngines', 65],
    ['sdkMaxResidentEngines', -1],
    ['chatTimeoutMs', 4999],
    ['chatTimeoutMs', 1_800_001],
    ['chainMaxItems', 0],
    ['chainMaxItems', 501],
    ['diskSpaceWarnGb', -1],
    ['diskSpaceCriticalGb', 100_001],
    ['transientAutoRetryLimit', -1],
    ['transientAutoRetryLimit', 1.5],
    ['codexMaxAgentThreads', 17],
    ['backgroundWatchdogMinutes', '60'],
  ];

  it.each(refused)('refuses %s = %j with 400 and saves nothing', async (key, value) => {
    const res = await patch({ theme: 'light', [key]: value });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_NUMERIC_PREFERENCE');
    const file = await readFile();
    // The whole body is refused — the valid key next to it is not saved either.
    expect(file.theme).toBe('dark');
    expect(file.backgroundWatchdogMinutes).toBe(60);
    if (key !== 'backgroundWatchdogMinutes') expect(file).not.toHaveProperty(key);
    expect(broadcastPreferencesChange).not.toHaveBeenCalled();
  });

  const accepted: Array<[string, number | null]> = [
    ['backgroundWatchdogMinutes', 5],
    ['backgroundWatchdogMinutes', 240],
    ['backgroundWatchdogMinutes', 45],
    ['backgroundStaleNoticeMinutes', 7],
    ['sdkIdleTimeoutMs', 0],
    ['sdkIdleTimeoutMs', 10_000],
    ['sdkIdleTimeoutMs', 120_000],
    ['sdkMaxResidentEngines', 0],
    ['sdkMaxResidentEngines', 64],
    ['chatTimeoutMs', 5000],
    ['chatTimeoutMs', 1_800_000],
    ['chainMaxItems', 1],
    ['chainMaxItems', 500],
    ['diskSpaceWarnGb', 0],
    ['diskSpaceCriticalGb', 0.5],
    ['transientAutoRetryLimit', 0],
    ['transientAutoRetryLimit', 12],
    ['codexMaxAgentThreads', 16],
    ['backgroundWatchdogMinutes', null],
  ];

  it.each(accepted)('saves %s = %j', async (key, value) => {
    const res = await patch({ [key]: value });
    expect(res.status).toBe(200);
    const file = await readFile();
    if (value === null) expect(file).not.toHaveProperty(key);
    else expect(file[key]).toBe(value);
  });

  it('names the accepted range in the message', async () => {
    await patch({ backgroundWatchdogMinutes: 999 });
    expect(translations.at(-1)).toEqual({
      key: 'preferences.invalidNumericPreferenceInteger',
      params: { key: 'backgroundWatchdogMinutes', min: 5, max: 240 },
    });
    await patch({ diskSpaceWarnGb: -1 });
    expect(translations.at(-1)).toEqual({
      key: 'preferences.invalidNumericPreference',
      params: { key: 'diskSpaceWarnGb', min: 0, max: 100_000 },
    });
    await patch({ transientAutoRetryLimit: -1 });
    expect(translations.at(-1)).toMatchObject({
      key: 'preferences.invalidNumericPreferenceAtLeast',
      params: { key: 'transientAutoRetryLimit', min: 0 },
    });
    await patch({ sdkIdleTimeoutMs: 5000 });
    expect(translations.at(-1)).toEqual({
      key: 'preferences.invalidNumericPreferenceOffOrAtLeast',
      params: { key: 'sdkIdleTimeoutMs', min: 10_000, off: 0 },
    });
  });
});
