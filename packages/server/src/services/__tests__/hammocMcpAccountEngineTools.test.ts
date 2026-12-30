/**
 * Story 61.9: unit coverage for the Hammoc MCP account / engine / server tools via injected
 * fake deps — account read (refresh branch, row cap), reconcile, both engines' state, Codex
 * models / usage (credits only on request), the reset-credit spend's `confirm` = the stock
 * now (mismatch, unreadable stock, not-effective), the managed install (started / joined /
 * already installed / unsupported) and the server state (update check on request, dev mode).
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type {
  AccountListResponse,
  CodexImageCleanupPreview,
  CodexImageCleanupState,
  CodexInstallState,
  CodexResetCreditsResponse,
  CodexStatusResponse,
} from '@hammoc/shared';
import {
  ACCOUNT_ENGINE_TOOL_LIMITS,
  HAMMOC_ACCOUNTS_RECONCILE_TOOL,
  HAMMOC_ACCOUNT_INFO_TOOL,
  HAMMOC_CODEX_INSTALL_TOOL,
  HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL,
  HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL,
  HAMMOC_CODEX_IMAGE_CLEANUP_TOOL,
  HAMMOC_CODEX_MODELS_TOOL,
  HAMMOC_CODEX_RESET_CREDIT_USE_TOOL,
  HAMMOC_CODEX_USAGE_TOOL,
  HAMMOC_ENGINE_STATUS_TOOL,
  HAMMOC_SERVER_STATUS_TOOL,
  registerAccountEngineTools,
  type AccountEngineToolDeps,
} from '../hammocMcpAccountEngineTools.js';
import type { GradeGateDeps } from '../hammocMcpGradeGate.js';
import { MANAGED_CODEX_DOWNLOAD_MB, MANAGED_CODEX_VERSION } from '../codexInstallService.js';
import { RUNNER_LAUNCH_TOOL_NAMES, classifyHammocMcpTool, gradeOf } from '../../utils/mcpToolPolicy.js';
import type { McpCallCeiling } from '../../utils/mcpGradePolicy.js';

type Res = { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type Handler = (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<Res>;
interface Captured {
  config: { description?: string; inputSchema?: Record<string, unknown>; annotations?: Record<string, unknown> };
  handler: Handler;
}

const bypass: McpCallCeiling = { provider: 'claude', mode: 'bypassPermissions', codex: { approvalPolicy: 'never', sandboxPolicy: 'danger-full-access' } };
const codexWorkspace: McpCallCeiling = { provider: 'codex', mode: 'auto', codex: { approvalPolicy: 'auto', sandboxPolicy: 'workspace-write' } };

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

const LIST: AccountListResponse = {
  accounts: [{ key: 'a@x.io', email: 'a@x.io', tier: 'max', active: true, lastUsedAt: 1 }],
  activeKey: 'a@x.io',
};
const CODEX_STATUS: CodexStatusResponse = {
  cliInstalled: false,
  authenticated: false,
  pinnedVersion: '0.159.3',
  platformSupported: true,
  install: { phase: 'idle' },
};
const CLEANUP_IDLE: CodexImageCleanupState = {
  status: 'idle', total: 0, done: 0, changed: 0, bytesBefore: 0, bytesAfter: 0, imagesRemoved: 0, generatedStripped: 0,
  imageCopyBytesFreed: 0, historyIndexBytesFreed: 0, skippedChanged: 0, errors: [],
};
const CLEANUP_PREVIEW: CodexImageCleanupPreview = {
  idleDays: 1, candidates: 12, candidateBytes: 3e9, totalRecords: 40, totalBytes: 5e9, skipped: { recent: 28 }, backupRunning: false,
};
const credits = (n: number): CodexResetCreditsResponse => ({ credits: { availableCount: n, applicableCount: n, limitReached: true } });

function makeDeps(over: Partial<AccountEngineToolDeps> = {}): AccountEngineToolDeps {
  let installState: CodexInstallState = { phase: 'idle' };
  return {
    cachedAccount: vi.fn(() => ({ account: { email: 'a@x.io', subscriptionType: 'max' }, fetchedAt: 5 })),
    refreshAccount: vi.fn(async () => undefined),
    listAccounts: vi.fn(async () => LIST),
    reconcileAccounts: vi.fn(async () => LIST),
    claudeStatus: vi.fn(async () => ({ cliInstalled: true, authenticated: true, apiKeySet: false, setupCommands: { install: '', login: '', apiKey: '' } })),
    codexStatus: vi.fn(async () => ({ ...CODEX_STATUS, install: installState })),
    codexModels: vi.fn(async () => ({ models: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', isDefault: true }] })),
    codexUsage: vi.fn(async () => ({ rateLimits: { primary: { usedPercent: 40, windowMinutes: 300 } } })),
    codexResetCredits: vi.fn(async () => credits(3)),
    consumeResetCredit: vi.fn(async () => ({ applied: true, credits: { availableCount: 2, applicableCount: 2, limitReached: false } })),
    codexInstall: {
      isSupported: vi.fn(() => true),
      installedPath: vi.fn(() => null),
      getState: vi.fn(() => installState),
      start: vi.fn(async () => {
        installState = { phase: 'downloading', receivedBytes: 0 };
      }),
    },
    serverInfo: vi.fn(async () => ({ isDevMode: false, isDebugMode: false, version: '1.2.3', packageName: 'hammoc', hostname: 'h', host: '0.0.0.0', port: 3000, localIP: '10.0.0.2' })),
    buildStatus: vi.fn(async () => ({ status: 'idle' })),
    diskSpace: vi.fn(async () => ({ volumes: [], warnBytes: 2 * 1024 ** 3, criticalBytes: 0.5 * 1024 ** 3 })),
    checkForUpdate: vi.fn(async () => ({ ok: true as const, currentVersion: '1.2.3', latestVersion: '1.3.0', updateAvailable: true })),
    imageCleanup: {
      preview: vi.fn(async (idleDays?: number) => ({ ...CLEANUP_PREVIEW, idleDays: idleDays ?? 1 })),
      start: vi.fn(async () => ({ state: { ...CLEANUP_IDLE, status: 'running' as const, idleDays: 1 } })),
      cancel: vi.fn(() => ({ ...CLEANUP_IDLE, status: 'running' as const })),
      getState: vi.fn(() => CLEANUP_IDLE),
    },
    ...over,
  };
}

function capture(deps: AccountEngineToolDeps, gate: GradeGateDeps = makeGateDeps()) {
  const tools = new Map<string, Captured>();
  const server = {
    registerTool: (name: string, config: Captured['config'], handler: Handler) => tools.set(name, { config, handler }),
  } as unknown as McpServer;
  registerAccountEngineTools(server, deps, gate);
  return tools;
}

const CTX = { sessionId: '00000000-0000-4000-8000-000000000001', projectSlug: 'proj', projectPath: '/abs/proj' };
const run = (tools: Map<string, Captured>, name: string, args: Record<string, unknown>) =>
  tools.get(name)!.handler(args, { authInfo: { extra: { hammoc: CTX } } });

describe('registration (AC 1)', () => {
  it('registers the eleven tools; the reset-credit spend is destructive with a required confirm', () => {
    const tools = capture(makeDeps());
    expect([...tools.keys()].sort()).toEqual(
      [
        HAMMOC_ACCOUNT_INFO_TOOL,
        HAMMOC_ACCOUNTS_RECONCILE_TOOL,
        HAMMOC_ENGINE_STATUS_TOOL,
        HAMMOC_CODEX_MODELS_TOOL,
        HAMMOC_CODEX_USAGE_TOOL,
        HAMMOC_CODEX_RESET_CREDIT_USE_TOOL,
        HAMMOC_CODEX_INSTALL_TOOL,
        HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL,
        HAMMOC_CODEX_IMAGE_CLEANUP_TOOL,
        HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL,
        HAMMOC_SERVER_STATUS_TOOL,
      ].sort(),
    );
    const spend = tools.get(HAMMOC_CODEX_RESET_CREDIT_USE_TOOL)!.config;
    expect(spend.annotations?.destructiveHint).toBe(true);
    expect(spend.description).toMatch(/Cannot be undone, and the weekly reset schedule may move/);
  });
});

describe('account (AC 9)', () => {
  it('reads the held value by default and asks again only with refresh; the list is token-free and capped', async () => {
    const many: AccountListResponse = {
      accounts: Array.from({ length: ACCOUNT_ENGINE_TOOL_LIMITS.listRows + 3 }, (_, i) => ({ key: `k${i}`, email: null, tier: null, active: false, lastUsedAt: i })),
      activeKey: null,
      drift: { actualKey: 'k1', actualEmail: null, ledgerKey: 'k2', ledgerEmail: null },
    };
    const deps = makeDeps({ listAccounts: vi.fn(async () => many) });
    const tools = capture(deps);
    const r = await run(tools, HAMMOC_ACCOUNT_INFO_TOOL, {});
    expect(deps.refreshAccount).not.toHaveBeenCalled();
    expect(r.structuredContent).toMatchObject({ account: { email: 'a@x.io' }, fetchedAt: 5, total: many.accounts.length, truncated: true, drift: many.drift });
    expect((r.structuredContent as { accounts: unknown[] }).accounts).toHaveLength(ACCOUNT_ENGINE_TOOL_LIMITS.listRows);
    await run(tools, HAMMOC_ACCOUNT_INFO_TOOL, { refresh: true });
    expect(deps.refreshAccount).toHaveBeenCalledTimes(1);
  });

  it('reconciles through the screen path; a Codex workspace-write caller is refused (global target)', async () => {
    const deps = makeDeps();
    expect((await run(capture(deps), HAMMOC_ACCOUNTS_RECONCILE_TOOL, {})).structuredContent).toMatchObject({ activeKey: 'a@x.io' });
    expect(deps.reconcileAccounts).toHaveBeenCalledTimes(1);
    const refused = await run(capture(deps, makeGateDeps(codexWorkspace)), HAMMOC_ACCOUNTS_RECONCILE_TOOL, {});
    expect(refused.isError).toBe(true);
    expect(deps.reconcileAccounts).toHaveBeenCalledTimes(1);
  });
});

describe('engines and Codex reads', () => {
  it('reads both engines, and reports one probe failure without failing the other', async () => {
    const deps = makeDeps({ claudeStatus: vi.fn(async () => { throw new Error('spawn failed'); }) });
    const r = await run(capture(deps), HAMMOC_ENGINE_STATUS_TOOL, {});
    expect(r.structuredContent).toMatchObject({ claude: { error: 'spawn failed' }, codex: { pinnedVersion: '0.159.3' } });
  });

  it('lists models and relays a catalog error', async () => {
    const tools = capture(makeDeps({ codexModels: vi.fn(async () => ({ models: [], error: 'not signed in' })) }));
    const r = await run(tools, HAMMOC_CODEX_MODELS_TOOL, {});
    expect(r.structuredContent).toEqual({ message: expect.any(String), models: [], total: 0, truncated: false, error: 'not signed in' });
  });

  it('reads the reset credits only when asked', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect((await run(tools, HAMMOC_CODEX_USAGE_TOOL, {})).structuredContent).not.toHaveProperty('resetCredits');
    expect(deps.codexResetCredits).not.toHaveBeenCalled();
    const r = await run(tools, HAMMOC_CODEX_USAGE_TOOL, { includeResetCredits: true });
    expect(r.structuredContent).toMatchObject({ resetCredits: { credits: { availableCount: 3 } } });
  });
});

describe('hammoc_codex_reset_credit_use — confirm is the stock now (AC 5, SM decision 6)', () => {
  it('spends when confirm restates the stock, reporting before / after', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_CODEX_RESET_CREDIT_USE_TOOL, { confirm: '3' });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toMatchObject({ applied: true, creditsBefore: 3, creditsAfter: 2 });
    // RU-05.3 v2 #3: the confirmed stock rides the spend, where spends are serialized.
    expect(deps.consumeResetCredit).toHaveBeenCalledWith(3);
  });

  it('relays a stock that moved before the spend (a parallel spend came first) as nothing spent (RU-05.3 v2 #3)', async () => {
    const deps = makeDeps({ consumeResetCredit: vi.fn(async () => ({ applied: false, failureReason: 'stock-changed' as const, credits: { availableCount: 2, applicableCount: 2, limitReached: false } })) });
    const r = await run(capture(deps), HAMMOC_CODEX_RESET_CREDIT_USE_TOOL, { confirm: '3' });
    expect(r.structuredContent).toMatchObject({ applied: false, failureReason: 'stock-changed' });
    expect(r.content[0].text).toMatch(/nothing was spent/);
  });

  it('refuses a stale confirm (a retry after a spend) without spending', async () => {
    const deps = makeDeps({ codexResetCredits: vi.fn(async () => credits(2)) });
    const r = await run(capture(deps), HAMMOC_CODEX_RESET_CREDIT_USE_TOOL, { confirm: '3' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/"2"/);
    expect(deps.consumeResetCredit).not.toHaveBeenCalled();
  });

  it('fails closed when the stock cannot be read', async () => {
    const deps = makeDeps({ codexResetCredits: vi.fn(async () => ({ unavailableReason: 'apikey-mode' as const })) });
    const r = await run(capture(deps), HAMMOC_CODEX_RESET_CREDIT_USE_TOOL, { confirm: '0' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/API key/);
    expect(r.content[0].text).toMatch(/there is nothing to spend/);
    expect(deps.consumeResetCredit).not.toHaveBeenCalled();
  });

  it('relays not-effective with the do-not-retry guidance', async () => {
    const deps = makeDeps({ consumeResetCredit: vi.fn(async () => ({ applied: false, failureReason: 'not-effective' as const, credits: { availableCount: 3, applicableCount: 3, limitReached: true } })) });
    const r = await run(capture(deps), HAMMOC_CODEX_RESET_CREDIT_USE_TOOL, { confirm: '3' });
    expect(r.structuredContent).toMatchObject({ applied: false, failureReason: 'not-effective', creditsBefore: 3, creditsAfter: 3 });
    expect(r.content[0].text).toMatch(/Do NOT call again/);
  });
});

describe('hammoc_codex_install (AC 10)', () => {
  it('starts, then joins the running install, and answers at once', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const first = await run(tools, HAMMOC_CODEX_INSTALL_TOOL, {});
    expect(first.structuredContent).toMatchObject({ outcome: 'started', install: { phase: 'downloading' } });
    expect(first.content[0].text).toMatch(/hammoc_engine_status/);
    expect((await run(tools, HAMMOC_CODEX_INSTALL_TOOL, {})).structuredContent).toMatchObject({ outcome: 'joined' });
    expect(deps.codexInstall.start).toHaveBeenCalledTimes(2);
  });

  it('changes nothing when already installed, and refuses an unsupported platform', async () => {
    const installed = makeDeps();
    installed.codexInstall.installedPath = vi.fn(() => '/home/.hammoc/bin/codex/0.159.3/codex');
    expect((await run(capture(installed), HAMMOC_CODEX_INSTALL_TOOL, {})).structuredContent).toMatchObject({ outcome: 'already-installed' });
    expect(installed.codexInstall.start).not.toHaveBeenCalled();
    const unsupported = makeDeps();
    unsupported.codexInstall.isSupported = vi.fn(() => false);
    const r = await run(capture(unsupported), HAMMOC_CODEX_INSTALL_TOOL, {});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/unsupported-platform/);
    expect(r.content[0].text).toMatch(/Tell the person/);
  });

  // RU-05.3 v2 verify9 new-A (verdict #12): the description stated "a few hundred MB" while the
  // pinned download is up to about 170 MB (manual §1.2 · §2.27, screen copy). The size comes from the
  // installer's constant, manual §2.27 (the SHIPPED shard) must say the same number for the pinned
  // version, and the first sentence — the tool's manual §12.21 line — must be the one in the shard,
  // so a bump that re-measures only one of them, or skips regenerating §12.21, fails here.
  it('states the pinned download size the manual states, and its §12.21 line is its first sentence', () => {
    const description = capture(makeDeps()).get(HAMMOC_CODEX_INSTALL_TOOL)?.config.description ?? '';
    const manualDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'resources', 'manual');
    const read = (file: string) => readFileSync(path.join(manualDir, file), 'utf8').replace(/\r\n/g, '\n');
    expect(description).not.toMatch(/hundred/i);
    const stated = /a download of up to about (\d+) MB/.exec(description)?.[1];
    expect(stated, 'size in the description').toBe(String(MANAGED_CODEX_DOWNLOAD_MB));
    const install = /downloads the Codex version it was verified against \(currently ([\d.]+), a download of up to about (\d+) MB/.exec(read('02-chat.md'));
    expect(install?.[1], 'manual §2.27 version').toBe(MANAGED_CODEX_VERSION);
    expect(install?.[2], 'manual §2.27 size').toBe(stated);
    // The generator's rule (scripts/generate-mcp-tool-list.ts): up to the first ". ", cut at the lead
    // clause past 200 characters — kept within 200 so the size stays on the list line.
    const flat = description.replace(/\s+/g, ' ').trim();
    const first = flat.slice(0, flat.search(/\.\s/));
    expect(first.length, 'first sentence fits the list line').toBeLessThanOrEqual(200);
    expect(first).toContain(`${MANAGED_CODEX_DOWNLOAD_MB} MB`);
    expect(read('12-harness-workbench.md')).toContain(`- \`${HAMMOC_CODEX_INSTALL_TOOL}\` *(change)* — ${first}.\n`);
  });
});

describe('hammoc_server_status (AC 9)', () => {
  it('reads info, build and disk; checks for an update only on request', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    const plain = await run(tools, HAMMOC_SERVER_STATUS_TOOL, {});
    expect(plain.structuredContent).toMatchObject({ server: { version: '1.2.3' }, build: { status: 'idle' }, diskSpace: { volumes: [] } });
    expect(plain.structuredContent).not.toHaveProperty('update');
    expect(deps.checkForUpdate).not.toHaveBeenCalled();
    expect((await run(tools, HAMMOC_SERVER_STATUS_TOOL, { checkUpdate: true })).structuredContent).toMatchObject({
      update: { supported: true, latestVersion: '1.3.0', updateAvailable: true },
    });
  });

  it('says a development checkout cannot check, and relays a registry failure', async () => {
    const dev = makeDeps({ checkForUpdate: vi.fn(async () => ({ ok: false as const, reason: 'not-applicable' as const })) });
    expect((await run(capture(dev), HAMMOC_SERVER_STATUS_TOOL, { checkUpdate: true })).structuredContent).toMatchObject({ update: { supported: false } });
    const down = makeDeps({ checkForUpdate: vi.fn(async () => ({ ok: false as const, reason: 'registry-error' as const })) });
    expect((await run(capture(down), HAMMOC_SERVER_STATUS_TOOL, { checkUpdate: true })).structuredContent).toMatchObject({ update: { error: expect.stringMatching(/npm/) } });
  });
});

describe('ISSUE-196: Codex image cleanup tools', () => {
  it('previews with the idle window and the current round state', async () => {
    const deps = makeDeps();
    const r = await run(capture(deps), HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL, { idleDays: 7 });
    expect(deps.imageCleanup.preview).toHaveBeenCalledWith(7);
    expect(r.structuredContent).toMatchObject({ preview: { idleDays: 7, candidates: 12 }, state: { status: 'idle' } });
  });

  it('starts only when confirm restates the candidate count now', async () => {
    const deps = makeDeps();
    const stale = await run(capture(deps), HAMMOC_CODEX_IMAGE_CLEANUP_TOOL, { confirm: '11' });
    expect(stale.isError).toBe(true);
    expect(stale.content[0].text).toMatch(/"12"/);
    expect(deps.imageCleanup.start).not.toHaveBeenCalled();
    const ok = await run(capture(deps), HAMMOC_CODEX_IMAGE_CLEANUP_TOOL, { confirm: '12' });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toMatchObject({ state: { status: 'running' } });
    expect(deps.imageCleanup.start).toHaveBeenCalledTimes(1);
  });

  it('refuses while a backup runs, without starting', async () => {
    const deps = makeDeps();
    deps.imageCleanup.preview = vi.fn(async () => ({ ...CLEANUP_PREVIEW, backupRunning: true, blocked: { code: 'backup-running' as const } }));
    const r = await run(capture(deps), HAMMOC_CODEX_IMAGE_CLEANUP_TOOL, { confirm: '12' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/backup or restore is running/);
    expect(deps.imageCleanup.start).not.toHaveBeenCalled();
  });

  it('the cleanup is destructive; cancel stops a running round', async () => {
    const deps = makeDeps();
    const tools = capture(deps);
    expect(tools.get(HAMMOC_CODEX_IMAGE_CLEANUP_TOOL)!.config.annotations?.destructiveHint).toBe(true);
    const r = await run(tools, HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL, {});
    expect(deps.imageCleanup.cancel).toHaveBeenCalledTimes(1);
    expect(r.content[0].text).toMatch(/stops after the current record/);
  });
});
