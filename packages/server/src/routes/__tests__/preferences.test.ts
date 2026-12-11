/**
 * Preferences Routes Tests
 * GET /api/preferences surfaces server-only metadata (_overrides). The engine-mode
 * billing gate was removed, so the response no longer carries _engineModeToggleEnabled.
 *
 * The router surfaces the default workspace template (now from the lightweight
 * workspaceContext module); peer services are mocked to isolate the route handler.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';

vi.mock('../../services/preferencesService.js', () => ({
  preferencesService: {
    getEffectivePreferences: vi.fn(),
    readPreferences: vi.fn(),
    writePreferences: vi.fn(),
  },
}));
vi.mock('../../services/representativeService.js', () => ({
  representativeService: { refreshIdentity: vi.fn() },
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
  TEMPLATE_VARIABLES: [{ name: 'gitBranch', description: 'Current git branch name' }],
}));
vi.mock('../../handlers/websocket.js', () => ({ broadcastPreferencesChange: vi.fn() }));
vi.mock('../../services/hammocMcpService.js', () => ({ hammocMcpService: { refreshToolVisibility: vi.fn() } }));

import preferencesRoutes from '../preferences.js';
import { preferencesService } from '../../services/preferencesService.js';
import { representativeService } from '../../services/representativeService.js';
import { hammocMcpService } from '../../services/hammocMcpService.js';
import { broadcastPreferencesChange } from '../../handlers/websocket.js';

describe('Preferences Routes — GET / metadata', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CHAT_TIMEOUT_MS;
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api/preferences', preferencesRoutes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns preferences with an _overrides array', async () => {
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ theme: 'dark' });

    const response = await request(app).get('/api/preferences');

    expect(response.status).toBe(200);
    expect(response.body.theme).toBe('dark');
    expect(Array.isArray(response.body._overrides)).toBe(true);
  });

  it('does not surface the removed engine-mode gate flag', async () => {
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ theme: 'dark' });

    const response = await request(app).get('/api/preferences');

    expect(response.status).toBe(200);
    expect(response.body._engineModeToggleEnabled).toBeUndefined();
  });

  it('flags CHAT_TIMEOUT_MS in _overrides when set via env', async () => {
    process.env.CHAT_TIMEOUT_MS = '60000';
    vi.mocked(preferencesService.getEffectivePreferences).mockResolvedValue({ theme: 'dark' });

    const response = await request(app).get('/api/preferences');

    expect(response.status).toBe(200);
    expect(response.body._overrides).toContain('chatTimeoutMs');
  });
});

describe('Preferences Routes — GET /system-prompt', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api/preferences', preferencesRoutes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns structured sections with all 4 keys and variables', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({});

    const response = await request(app).get('/api/preferences/system-prompt');

    expect(response.status).toBe(200);
    expect(response.body.sections).toBeDefined();
    expect(response.body.sections.common).toBe('common-section');
    expect(response.body.sections.sdk).toBe('sdk-section');
    expect(response.body.sections.cli).toBe('cli-section');
    expect(response.body.sections.bmad).toBe('bmad-section');
    expect(Array.isArray(response.body.variables)).toBe(true);
    expect(response.body.variables[0].name).toBe('gitBranch');
  });

  it('includes userArea from stored preferences', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({
      customSystemPrompt: 'my custom instructions',
    });

    const response = await request(app).get('/api/preferences/system-prompt');

    expect(response.status).toBe(200);
    expect(response.body.userArea).toBe('my custom instructions');
  });

  it('returns undefined userArea when no customSystemPrompt is set', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({});

    const response = await request(app).get('/api/preferences/system-prompt');

    expect(response.status).toBe(200);
    expect(response.body.userArea).toBeUndefined();
  });
});

describe('Preferences Routes — GET /codex-instructions (Story 44.6)', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api/preferences', preferencesRoutes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns identity + bmad sections and variables — no engineType axis on this surface', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({});

    const response = await request(app).get('/api/preferences/codex-instructions');

    expect(response.status).toBe(200);
    expect(response.body.sections.identity).toBe('codex-identity-section');
    // RU-13.1 v2 #9: the waiting-question section a new thread gets (unless async questions
    // are chosen) is part of the fixed sections the editor shows.
    expect(response.body.sections.questions).toBe('codex-questions-section');
    expect(response.body.sections.bmad).toBe('bmad-section');
    expect(response.body.engineType).toBeUndefined();
    expect(Array.isArray(response.body.variables)).toBe(true);
  });

  it('includes userArea from codexCustomInstructions — never from customSystemPrompt', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({
      customSystemPrompt: 'claude text',
      codexCustomInstructions: 'codex text',
    });

    const response = await request(app).get('/api/preferences/codex-instructions');

    expect(response.status).toBe(200);
    expect(response.body.userArea).toBe('codex text');
  });

  it('returns undefined userArea when codexCustomInstructions is unset (even with Claude prompt set)', async () => {
    vi.mocked(preferencesService.readPreferences).mockResolvedValue({
      customSystemPrompt: 'claude text',
    });

    const response = await request(app).get('/api/preferences/codex-instructions');

    expect(response.status).toBe(200);
    expect(response.body.userArea).toBeUndefined();
  });
});

describe('Preferences Routes — PATCH / representative name (BS-45)', () => {
  let app: express.Application;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(preferencesService.writePreferences).mockImplementation(async (p) => p);
    vi.mocked(representativeService.refreshIdentity).mockResolvedValue();
    app = express();
    app.use(express.json());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.use((req: any, _res: any, next: any) => { req.t = (key: string) => key; req.language = 'en'; next(); });
    app.use('/api/preferences', preferencesRoutes);
  });

  it('rewrites the name file when the name changes — including a reset to default', async () => {
    expect((await request(app).patch('/api/preferences').send({ assistantName: '준' })).status).toBe(200);
    expect((await request(app).patch('/api/preferences').send({ assistantName: null })).status).toBe(200);
    expect(representativeService.refreshIdentity).toHaveBeenCalledTimes(2);
  });

  it('leaves the name file alone for other preferences', async () => {
    await request(app).patch('/api/preferences').send({ displayName: 'Choi' });
    expect(representativeService.refreshIdentity).not.toHaveBeenCalled();
  });

  it('BS-47: takes the assistant switch as a boolean or null, refusing anything else', async () => {
    expect((await request(app).patch('/api/preferences').send({ assistantEnabled: false })).status).toBe(200);
    expect((await request(app).patch('/api/preferences').send({ assistantEnabled: null })).status).toBe(200);
    const bad = await request(app).patch('/api/preferences').send({ assistantEnabled: 'off' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_ASSISTANT_ENABLED');
    expect(preferencesService.writePreferences).toHaveBeenCalledTimes(2);
  });

  it('Story 63.5: takes Hami bubble switches as known kinds to booleans, or null', async () => {
    expect((await request(app).patch('/api/preferences').send({ hamiBubbles: { decision: false, hamiReply: true } })).status).toBe(200);
    expect((await request(app).patch('/api/preferences').send({ hamiBubbles: {} })).status).toBe(200);
    expect((await request(app).patch('/api/preferences').send({ hamiBubbles: null })).status).toBe(200);
    for (const bad of [{ unknownKind: true }, { decision: 'off' }, [true], 'on', true]) {
      const res = await request(app).patch('/api/preferences').send({ hamiBubbles: bad });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_HAMI_BUBBLES');
    }
    expect(preferencesService.writePreferences).toHaveBeenCalledTimes(3);
  });

  it('Story 61.2: takes the global tool bundles as a selection or null, re-matches MCP sessions and broadcasts', async () => {
    vi.mocked(preferencesService.writePreferences).mockImplementation(async (p) => p as never);
    const ok = await request(app).patch('/api/preferences').send({ hammocToolsDefault: { preset: 'off', extra: 1 } });
    expect(ok.status).toBe(200);
    expect(preferencesService.writePreferences).toHaveBeenLastCalledWith({ hammocToolsDefault: { preset: 'off' } });
    expect(vi.mocked(broadcastPreferencesChange).mock.calls.at(-1)?.[0]).toMatchObject({ hammocToolsDefault: { preset: 'off' } });
    expect((await request(app).patch('/api/preferences').send({ hammocToolsDefault: null })).status).toBe(200);
    expect(hammocMcpService.refreshToolVisibility).toHaveBeenCalledTimes(2);
    const bad = await request(app).patch('/api/preferences').send({ hammocToolsDefault: { preset: 'custom', bundles: [] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_HAMMOC_TOOLS');
    expect(preferencesService.writePreferences).toHaveBeenCalledTimes(2);
    await request(app).patch('/api/preferences').send({ theme: 'dark' });
    expect(hammocMcpService.refreshToolVisibility).toHaveBeenCalledTimes(2);
  });

  it('RU-13.2 v2 verify2 #16: takes the Claude turn limits in their range or null, refusing the rest', async () => {
    for (const ok of [
      { maxThinkingTokens: 1024 }, { maxThinkingTokens: 128_000 }, { maxThinkingTokens: null },
      { maxTurns: 1 }, { maxTurns: 100 }, { maxTurns: null },
      { maxBudgetUsd: 0.01 }, { maxBudgetUsd: 100 }, { maxBudgetUsd: null },
    ]) {
      expect((await request(app).patch('/api/preferences').send(ok)).status, JSON.stringify(ok)).toBe(200);
    }
    for (const bad of [
      { maxThinkingTokens: 100 }, { maxThinkingTokens: 0 }, { maxThinkingTokens: 2048.5 },
      { maxTurns: 0 }, { maxTurns: -5 }, { maxTurns: 2.5 }, { maxTurns: '10' },
      { maxBudgetUsd: 999 }, { maxBudgetUsd: 0 },
      { maxThinkingTokens: 2048, maxTurns: 0 },
    ]) {
      const res = await request(app).patch('/api/preferences').send(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('INVALID_CLAUDE_TURN_LIMIT');
    }
    expect(preferencesService.writePreferences).toHaveBeenCalledTimes(9);
  });

  // RU-13.1 v2 #10: null clears the server log level (a backup restore's replacement patch sends
  // it) — the save answered 500 after it had already saved; a non-level is refused before saving.
  it('RU-13.1 v2 #10: takes the server log level as a level name or null, refusing the rest', async () => {
    expect((await request(app).patch('/api/preferences').send({ debugServerLogLevel: 'DEBUG' })).status).toBe(200);
    expect((await request(app).patch('/api/preferences').send({ debugServerLogLevel: null })).status).toBe(200);
    for (const bad of [5, { a: 1 }, 'FOO', 'debug', '3', true]) {
      const res = await request(app).patch('/api/preferences').send({ debugServerLogLevel: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.error.code).toBe('INVALID_SERVER_LOG_LEVEL');
    }
    expect(preferencesService.writePreferences).toHaveBeenCalledTimes(2);
  });

  it('still answers 200 when the rewrite fails', async () => {
    vi.mocked(representativeService.refreshIdentity).mockRejectedValue(new Error('disk'));
    expect((await request(app).patch('/api/preferences').send({ assistantName: 'Mo' })).status).toBe(200);
  });
});
