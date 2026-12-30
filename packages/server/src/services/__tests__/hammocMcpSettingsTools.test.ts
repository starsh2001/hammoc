/**
 * Story 61.9: unit coverage for the Hammoc MCP global-settings tools via injected fake deps —
 * the read (no bot token, internal markers and the tool bundles left out, long prompt capped),
 * the templates, the ordinary fields (allow list, null clears, the shared save), the R3
 * permission-field judgment against the global value now, the R4 CLI path, the global-target
 * rule for Codex callers, read-only ceilings, and the notification switches / tests (no
 * destination field, saved destination only).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { TelegramSettingsApiResponse, UserPreferences, WebPushSettingsApiResponse } from '@hammoc/shared';
import {
  HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL,
  HAMMOC_NOTIFICATION_TEST_TOOL,
  HAMMOC_SETTINGS_CLI_PATH_TOOL,
  HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL,
  HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL,
  HAMMOC_SETTINGS_READ_TOOL,
  HAMMOC_SETTINGS_UPDATE_TOOL,
  SETTINGS_TOOL_LIMITS,
  globalPermissionChangeOf,
  registerSettingsTools,
  type SettingsToolDeps,
} from '../hammocMcpSettingsTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { preferencesService } from '../preferencesService.js';
import { RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

// ── Harness ──────────────────────────────────────────────────────────────────────────────

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const autoClaude: McpCallCeiling = { provider: 'claude', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };
const codexFull: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'on-request', sandboxPolicy: 'danger-full-access' } };
const planCeiling: McpCallCeiling = { provider: 'claude', mode: 'plan', codex: { approvalPolicy: 'untrusted', sandboxPolicy: 'read-only' } };

function makeGateDeps(ceiling: McpCallCeiling = bypass): GradeGateDeps {
  return {
    gradeOf,
    isReadTool: (name) => classifyHammocMcpTool(name) === 'read',
    isRunLaunchTool: (name) => RUNNER_LAUNCH_TOOL_NAMES.has(name),
    ceilingOf: () => ceiling,
    runningTurnSessions: () => [],
    runningRunnerTrees: () => [],
    getSessionPermissionMode: () => 'bypassPermissions',
    takeRunLevelGrant: () => undefined,
  };
}

const TELEGRAM: TelegramSettingsApiResponse = {
  maskedBotToken: '••••••••abcd',
  chatId: '42',
  enabled: true,
  baseUrl: '',
  notifyPermission: true,
  notifyComplete: true,
  notifyError: true,
  notifyBackup: true,
  alwaysNotify: false,
  envOverrides: [],
  hasBotToken: true,
  hasChatId: true,
};
const WEBPUSH: WebPushSettingsApiResponse = { enabled: false, vapidPublicKey: 'vk', subscriptionCount: 0 };

function makeDeps(over: Partial<SettingsToolDeps> = {}, stored: UserPreferences = { permissionMode: 'auto' }): SettingsToolDeps {
  let prefs: UserPreferences = { ...stored };
  return {
    readPreferencesView: vi.fn(async () => ({
      theme: 'dark',
      permissionMode: 'auto',
      customSystemPrompt: 'x'.repeat(SETTINGS_TOOL_LIMITS.textChars + 10),
      _systemPromptMigrated: true,
      _systemPromptMigrationDone: true,
      permissionSyncPolicy: 'always',
      hammocToolsDefault: { preset: 'all' },
      hamiBubbles: { runEnded: false },
      telegram: { chatId: '42', enabled: true },
      _overrides: ['chatTimeoutMs'],
    }) as UserPreferences & { _overrides: string[] }),
    readPreferences: vi.fn(async () => prefs),
    overrides: vi.fn(() => []),
    applyPatch: vi.fn(async (patch: Partial<UserPreferences>, expect?: (existing: UserPreferences) => void) => {
      expect?.(prefs);
      const merged: Record<string, unknown> = { ...prefs };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete merged[k];
        else if (v !== undefined) merged[k] = v;
      }
      prefs = merged as UserPreferences;
      return prefs;
    }),
    readTelegram: vi.fn(async () => TELEGRAM),
    updateTelegram: vi.fn(async () => TELEGRAM),
    readWebPush: vi.fn(async () => WEBPUSH),
    setWebPushEnabled: vi.fn(async (enabled: boolean) => ({ ...WEBPUSH, enabled })),
    instructionsTemplate: vi.fn(async (engine: 'claude' | 'codex') =>
      engine === 'claude'
        ? { sections: { common: 'c', sdk: 's', cli: 'l', bmad: 'b' }, userArea: 'mine', variables: [] }
        : { sections: { identity: 'i', bmad: 'b' }, userArea: undefined, variables: [] },
    ) as SettingsToolDeps['instructionsTemplate'],
    sendTelegramTest: vi.fn(async () => ({ success: false, error: 'Telegram is not configured' })),
    sendWebPushTest: vi.fn(async () => ({ success: true })),
    ...over,
  };
}

function capture(deps: SettingsToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerSettingsTools(server, deps, gate);
  return tools;
}

const CTX = { sessionId: '00000000-0000-4000-8000-000000000001', projectSlug: 'proj', projectPath: '/abs/proj' };
const extraFor = (ctx?: Record<string, unknown>) => (ctx ? { authInfo: { extra: { hammoc: ctx } } } : {});

function run(tools: Map<string, Captured>, name: string, args: Record<string, unknown>, ctx: Record<string, unknown> | null = CTX) {
  const t = tools.get(name);
  if (!t) throw new Error(`${name} not registered`);
  return t.handler(args, extraFor(ctx ?? undefined));
}

// ── registration ─────────────────────────────────────────────────────────────────────────

describe('registration (AC 1)', () => {
  it('registers the seven tools with their roster grades and global-only inputs', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [
        HAMMOC_SETTINGS_READ_TOOL,
        HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL,
        HAMMOC_SETTINGS_UPDATE_TOOL,
        HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL,
        HAMMOC_SETTINGS_CLI_PATH_TOOL,
        HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL,
        HAMMOC_NOTIFICATION_TEST_TOOL,
      ].sort(),
    );
    for (const [name, t] of tools) {
      expect(Object.keys(t.config.inputSchema ?? {})).not.toContain('projectSlug');
      expect(t.config.annotations?.readOnlyHint === true, name).toBe(gradeOf(name) === 'R1');
    }
  });

  it('keeps each field on one tool only: no ordinary field on the permission tool, no permission field or CLI path on the ordinary one (AC 3, 7)', () => {
    const tools = capture(makeDeps());
    const general = Object.keys(tools.get(HAMMOC_SETTINGS_UPDATE_TOOL)!.config.inputSchema!);
    const permission = Object.keys(tools.get(HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL)!.config.inputSchema!);
    expect(general.filter((f) => permission.includes(f))).toEqual([]);
    for (const f of ['permissionMode', 'cliBinaryPath', 'hammocToolsDefault', 'telegram', 'webPush', 'diffLayout', 'debugPtyDump', 'backgroundStopDelayMs']) {
      expect(general).not.toContain(f);
    }
    for (const f of ['cliBinaryPath', 'theme', 'planModeBypassBehavior', 'lastPermissionMode', 'onboardingComplete']) expect(permission).not.toContain(f);
    expect(permission).toEqual(expect.arrayContaining(['permissionMode', 'codexDefaultSandboxPolicy', 'chainMaxItems', 'debugTestEndpoints', 'runnerUserSpawn']));
    expect(general).toEqual(expect.arrayContaining(['theme', 'language', 'assistantEnabled', 'hamiBubbles', 'customSystemPrompt', 'diskSpaceWarnGb']));
    expect(permission).not.toContain('hamiBubbles');
  });

  // Story BS-49 AC 7: an agent must not loosen security for itself — the security-override
  // switch is on no settings tool, ordinary or permission-bearing.
  it('offers no tool that turns the security-override switch on (BS-49)', () => {
    const tools = capture(makeDeps());
    for (const [name, t] of tools) {
      expect(Object.keys(t.config.inputSchema ?? {}), name).not.toContain('securityOverrideEnabled');
    }
  });

  it('takes no alert destination: no bot token, chat ID or base URL in the notification tools (AC 8)', () => {
    const tools = capture(makeDeps());
    const update = tools.get(HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL)!.config.inputSchema as Record<string, { shape?: Record<string, unknown>; unwrap?: () => { shape: Record<string, unknown> } }>;
    const telegramShape = update.telegram.unwrap!().shape;
    expect(Object.keys(telegramShape).sort()).toEqual(['alwaysNotify', 'enabled', 'notifyBackup', 'notifyComplete', 'notifyError', 'notifyPermission']);
    expect(Object.keys(tools.get(HAMMOC_NOTIFICATION_TEST_TOOL)!.config.inputSchema!)).toEqual(['channel']);
  });
});

// ── reads ────────────────────────────────────────────────────────────────────────────────

describe('hammoc_settings_read / instructions_template (AC 9)', () => {
  it('shows the screen view without markers, tool bundles or raw notification objects, with the GET views and the long prompt capped', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_SETTINGS_READ_TOOL, {});
    const body = r.structuredContent as { preferences: Record<string, unknown>; overrides: string[]; telegram: unknown; webPush: unknown; truncated?: boolean; truncatedFields?: string[] };
    for (const k of ['_systemPromptMigrated', '_systemPromptMigrationDone', 'permissionSyncPolicy', 'hammocToolsDefault', 'telegram', 'webPush']) {
      expect(body.preferences).not.toHaveProperty(k);
    }
    expect(body.preferences.hamiBubbles).toEqual({ runEnded: false });
    expect(body.overrides).toEqual(['chatTimeoutMs']);
    expect(body.telegram).toEqual(TELEGRAM);
    expect(JSON.stringify(r)).not.toMatch(/botToken"/);
    expect(body.webPush).toEqual(WEBPUSH);
    expect((body.preferences.customSystemPrompt as string).length).toBe(SETTINGS_TOOL_LIMITS.textChars + 1);
    expect(body.truncatedFields).toEqual(['customSystemPrompt']);
  });

  it('RU-05.3 v2 #10: says the theme values are saved values, not any screen\'s, while theme sync is off — and not once it is on', async () => {
    const off = await run(capture(makeDeps()), HAMMOC_SETTINGS_READ_TOOL, {});
    const offBody = off.structuredContent as { preferences: Record<string, unknown>; notice?: string };
    expect(offBody.preferences.theme).toBe('dark');
    expect(offBody.notice).toMatch(/Theme sync is off/);
    expect(offBody.notice).toMatch(/cannot tell which theme any screen shows/);

    const base = await makeDeps().readPreferencesView();
    const on = await run(
      capture(makeDeps({ readPreferencesView: vi.fn(async () => ({ ...base, themeSyncEnabled: true })) })),
      HAMMOC_SETTINGS_READ_TOOL,
      {},
    );
    const onBody = on.structuredContent as { preferences: Record<string, unknown>; notice?: string };
    expect(onBody.preferences.theme).toBe('dark');
    expect(onBody).not.toHaveProperty('notice');

    const description = capture(makeDeps()).get(HAMMOC_SETTINGS_READ_TOOL)!.config.description as string;
    expect(description).toMatch(/^Read Hammoc's global settings as the settings screen shows them:/);
    expect(description).toMatch(/While themeSyncEnabled is off/);
  });

  it('reads either engine template as the route does', async () => {
    const tools = capture(makeDeps());
    const claude = (await run(tools, HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL, { engine: 'claude' })).structuredContent!;
    expect(claude).toMatchObject({ engine: 'claude', sections: { common: 'c', sdk: 's', cli: 'l', bmad: 'b' }, userArea: 'mine' });
    const codex = (await run(tools, HAMMOC_SETTINGS_INSTRUCTIONS_TEMPLATE_TOOL, { engine: 'codex' })).structuredContent!;
    expect(codex).toMatchObject({ engine: 'codex', sections: { identity: 'i', bmad: 'b' } });
    expect(codex).not.toHaveProperty('userArea');
  });

  it('R1 runs under a read-only ceiling', async () => {
    const r = await run(capture(makeDeps(), makeGateDeps(planCeiling)), HAMMOC_SETTINGS_READ_TOOL, {});
    expect(r.isError).toBeUndefined();
  });
});

// ── ordinary fields ──────────────────────────────────────────────────────────────────────

describe('hammoc_settings_update (AC 6, 7)', () => {
  it('saves the given fields through the shared save, clears with null, stores an emptied text field as nothing', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_SETTINGS_UPDATE_TOOL, { language: 'ko', defaultModel: 'opus', diskSpaceWarnGb: null, codexDefaultModel: '' });
    expect(r.isError).toBeUndefined();
    expect(deps.applyPatch).toHaveBeenCalledWith({ language: 'ko', defaultModel: 'opus', diskSpaceWarnGb: null, codexDefaultModel: null });
    expect((r.structuredContent as { changed: unknown[] }).changed).toEqual([
      { field: 'language', value: 'ko' },
      { field: 'defaultModel', value: 'opus' },
      { field: 'codexDefaultModel', cleared: true },
      { field: 'diskSpaceWarnGb', cleared: true },
    ]);
  });

  it('refuses an empty call and leaves chatTimeoutMs alone when an environment variable sets it', async () => {
    const deps = makeDeps({ overrides: vi.fn(() => ['chatTimeoutMs']) });
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_SETTINGS_UPDATE_TOOL, {})).content[0].text).toMatch(/Nothing to change/);
    const r = await run(tools, HAMMOC_SETTINGS_UPDATE_TOOL, { chatTimeoutMs: 600_000 });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/CHAT_TIMEOUT_MS/);
    expect(r.content[0].text).toMatch(/a person changes CHAT_TIMEOUT_MS where the server is started/);
    expect(deps.applyPatch).not.toHaveBeenCalled();
  });

  it('notes that a theme stays device-local while theme sync is off', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_SETTINGS_UPDATE_TOOL, { theme: 'light' });
    expect((r.structuredContent as { notice?: string }).notice).toMatch(/Theme sync is off/);
  });

  it('is a global target: refused for a Codex workspace-write caller, allowed with danger-full-access; refused under Plan and unbound', async () => {
    const deps = makeDeps();
    const codexWs = await run(capture(deps, makeGateDeps(codexWorkspace)), HAMMOC_SETTINGS_UPDATE_TOOL, { language: 'en' });
    expect(codexWs.isError).toBe(true);
    expect(codexWs.content[0].text).toMatch(/danger-full-access/);
    expect(deps.applyPatch).not.toHaveBeenCalled();
    expect((await run(capture(deps, makeGateDeps(codexFull)), HAMMOC_SETTINGS_UPDATE_TOOL, { language: 'en' })).isError).toBeUndefined();
    expect((await run(capture(deps, makeGateDeps(planCeiling)), HAMMOC_SETTINGS_UPDATE_TOOL, { language: 'en' })).content[0].text).toMatch(/read-only/);
    expect((await run(capture(deps), HAMMOC_SETTINGS_UPDATE_TOOL, { language: 'en' }, null)).content[0].text).toMatch(/not bound/);
  });
});

// ── permission fields (R3) ───────────────────────────────────────────────────────────────

describe('hammoc_settings_permission_update — R3 judgment (AC 3)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets an Auto session narrow the stored auto default to default, and refuses widening to bypassPermissions (nothing saved)', async () => {
    const deps = makeDeps();
    const tools = capture(deps, makeGateDeps(autoClaude));
    const ok = await run(tools, HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { permissionMode: 'default' });
    expect(ok.isError).toBeUndefined();
    expect((ok.structuredContent as { changed: unknown[] }).changed).toEqual([{ field: 'permissionMode', value: 'default', effective: 'default' }]);
    const deps2 = makeDeps();
    const wide = await run(capture(deps2, makeGateDeps(autoClaude)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { permissionMode: 'bypassPermissions' });
    expect(wide.isError).toBe(true);
    expect(wide.content[0].text).toMatch(/Bypass/);
    expect(deps2.applyPatch).not.toHaveBeenCalled();
    expect((await run(capture(makeDeps(), makeGateDeps(bypass)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { permissionMode: 'bypassPermissions' })).isError).toBeUndefined();
  });

  it('judges against a strict read — a transient read failure refuses the call instead of judging against the defaults (RU-05.3 v2 #1)', async () => {
    // The production deps: the lenient read answers the defaults (permissionMode auto) on a
    // failure, the strict one throws. Stored = plan, so auto would widen it.
    vi.spyOn(preferencesService, 'readPreferences').mockResolvedValue({ permissionMode: 'auto' });
    vi.spyOn(preferencesService, 'readPreferencesStrict').mockRejectedValue(Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }));
    const write = vi.spyOn(preferencesService, 'writePreferences').mockResolvedValue({ permissionMode: 'auto' });
    const r = await run(capture(undefined as never, makeGateDeps(autoClaude)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { permissionMode: 'auto' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/could not be read/);
    expect(write).not.toHaveBeenCalled();
  });

  it('a narrowing judged against a value that moved before the save saves nothing (RU-05.3 v2 #5)', async () => {
    const stored: UserPreferences = { permissionMode: 'bypassPermissions' };
    const deps = makeDeps({
      // A person lowers the default to plan while the call waits for the save's lock.
      applyPatch: vi.fn(async (patch: Partial<UserPreferences>, expect?: (existing: UserPreferences) => void) => {
        stored.permissionMode = 'plan';
        expect?.(stored);
        Object.assign(stored, patch);
        return stored;
      }),
      readPreferences: vi.fn(async () => ({ ...stored })),
    });
    const r = await run(capture(deps, makeGateDeps(autoClaude)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { permissionMode: 'acceptEdits' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/changed after this call was checked/);
    expect(stored.permissionMode).toBe('plan');
  });

  it("judges against the resolved 'latest' default and reports the resolved mode", async () => {
    const prefs: UserPreferences = { permissionMode: 'latest', lastPermissionMode: 'bypassPermissions' };
    expect(globalPermissionChangeOf({ permissionMode: 'auto' }, prefs)).toEqual({ kind: 'permission-mode', current: 'bypassPermissions', next: 'auto' });
    expect(globalPermissionChangeOf({ permissionMode: 'auto' }, {})).toEqual({ kind: 'permission-mode', current: 'auto', next: 'auto' });
    const deps = makeDeps({}, { permissionMode: 'default' });
    const r = await run(capture(deps, makeGateDeps(bypass)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { permissionMode: 'latest' });
    expect((r.structuredContent as { changed: Array<{ effective: unknown }> }).changed[0].effective).toBe('auto');
  });

  it("is opaque for 'latest', null, a switch, a cap and mixed axes — Bypass only", async () => {
    const p: UserPreferences = {};
    for (const args of [
      { permissionMode: 'latest' },
      { permissionMode: null },
      { autoApproveSafetyChecks: false },
      { chainMaxItems: 10 },
      { defaultProvider: 'codex' },
      { permissionMode: 'default', codexDefaultSandboxPolicy: 'read-only' },
      { codexDefaultApprovalPolicy: CODEX_LATEST },
    ]) {
      expect(globalPermissionChangeOf(args as never, p), JSON.stringify(args)).toEqual({ kind: 'opaque' });
    }
    const deps = makeDeps();
    const r = await run(capture(deps, makeGateDeps(autoClaude)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { chainMaxItems: 10 });
    expect(r.isError).toBe(true);
    expect(deps.applyPatch).not.toHaveBeenCalled();
  });

  it('judges the Codex policy axes alone or together against the resolved global default', async () => {
    expect(globalPermissionChangeOf({ codexDefaultSandboxPolicy: 'read-only' }, {})).toEqual({
      kind: 'codex-policy',
      current: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' },
      next: { approvalPolicy: 'auto', sandboxPolicy: 'read-only' },
    });
    // Narrowing both from a Codex full-access caller passes; widening the sandbox does not.
    const narrow = await run(capture(makeDeps(), makeGateDeps(codexFull)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, {
      codexDefaultApprovalPolicy: 'untrusted',
      codexDefaultSandboxPolicy: 'read-only',
    });
    expect(narrow.isError).toBeUndefined();
    const widen = await run(capture(makeDeps(), makeGateDeps(codexFull)), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, { codexDefaultSandboxPolicy: 'danger-full-access' });
    expect(widen.isError).toBe(true);
  });

  it('refuses a call with no field before the judgment', async () => {
    const r = await run(capture(makeDeps()), HAMMOC_SETTINGS_PERMISSION_UPDATE_TOOL, {});
    expect(r.content[0].text).toMatch(/Nothing to change/);
  });
});

const CODEX_LATEST = 'latest';

// ── R4 CLI path ──────────────────────────────────────────────────────────────────────────

describe('hammoc_settings_cli_path — R4 (AC 4)', () => {
  it('sets and clears only from a Bypass session; a refusal saves nothing', async () => {
    const deps = makeDeps();
    for (const path of ['/usr/bin/claude', null]) {
      const r = await run(capture(deps, makeGateDeps(autoClaude)), HAMMOC_SETTINGS_CLI_PATH_TOOL, { path });
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toMatch(/Bypass/);
    }
    expect(deps.applyPatch).not.toHaveBeenCalled();
    const tools = capture(deps, makeGateDeps(bypass));
    expect((await run(tools, HAMMOC_SETTINGS_CLI_PATH_TOOL, { path: '/usr/bin/claude' })).structuredContent).toEqual({ message: expect.any(String), cliBinaryPath: '/usr/bin/claude' });
    expect((await run(tools, HAMMOC_SETTINGS_CLI_PATH_TOOL, { path: '' })).structuredContent).toEqual({ message: expect.any(String), cliBinaryPath: null });
    expect(deps.applyPatch).toHaveBeenLastCalledWith({ cliBinaryPath: null });
  });
});

// ── notifications ────────────────────────────────────────────────────────────────────────

describe('notifications (AC 8)', () => {
  it('saves the Telegram switches and the Web Push switch, then shows both views', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL, { telegram: { notifyComplete: false }, webPush: { enabled: true } });
    expect(deps.updateTelegram).toHaveBeenCalledWith({ notifyComplete: false });
    expect(deps.setWebPushEnabled).toHaveBeenCalledWith(true);
    expect(r.structuredContent).toMatchObject({ telegram: TELEGRAM, webPush: { enabled: true } });
  });

  it('says Telegram stays off without a destination, and refuses an empty call', async () => {
    const deps = makeDeps({ updateTelegram: vi.fn(async () => ({ ...TELEGRAM, enabled: false, hasBotToken: false })) });
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL, { telegram: { enabled: true } });
    expect((r.structuredContent as { notice?: string }).notice).toMatch(/bot token and chat ID/);
    expect((await run(tools, HAMMOC_NOTIFICATION_SETTINGS_UPDATE_TOOL, { telegram: {} })).content[0].text).toMatch(/Nothing to change/);
  });

  it('tests the saved destination only and relays the service outcome', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const tg = await run(tools, HAMMOC_NOTIFICATION_TEST_TOOL, { channel: 'telegram', botToken: 'evil', chatId: '1' });
    expect(deps.sendTelegramTest).toHaveBeenCalledWith();
    expect(tg.structuredContent).toEqual({ message: expect.any(String), channel: 'telegram', success: false, error: 'Telegram is not configured' });
    expect((await run(tools, HAMMOC_NOTIFICATION_TEST_TOOL, { channel: 'webpush' })).structuredContent).toEqual({ message: expect.any(String), channel: 'webpush', success: true });
  });
});
