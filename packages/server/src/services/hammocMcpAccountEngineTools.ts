/**
 * Story 61.9: Hammoc MCP account / engine / server tools — what a person reads and does in the
 * settings screen's account, engine and "about" sections: the Claude account and the stored
 * account list (with the screen's "reconcile" repair), the Claude CLI and Codex install /
 * sign-in state, the Codex model catalog, Codex usage and its reset-credit stock, spending a
 * reset credit, the managed Codex install, and the server's info, build state, disk space and
 * update check.
 *
 * Every tool registers through the grade gate (registerGradedTool — Story 61.1) and is global
 * (no project). The calls are the ones the REST routes make (accountController's list /
 * reconcile, cliController's install start, serverController's info / build / update check,
 * the account / CLI / Codex / disk services). Signing in, signing out and switching the
 * account stay the person's (decision 3).
 *
 * Deps are injectable so unit tests cover every handler judgment with fakes; production defaults
 * dereference service bindings ONLY inside function bodies (40.3/40.4 cyclic-import discipline).
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  isCodexInstallActive,
  type AccountInfoResponse,
  type AccountListResponse,
  type CLIStatusResponse,
  type CodexInstallState,
  type CodexModelsResponse,
  type CodexResetCreditConsumeResponse,
  type CodexResetCreditsResponse,
  type CodexStatusResponse,
  type CodexUsageResponse,
  type DiskSpaceStatus,
  type CodexImageCleanupPreview,
  type CodexImageCleanupState,
} from '@hammoc/shared';
import { mcpToolError, toolResult } from '../utils/mcpToolPolicy.js';
import { GradeTargetError, registerGradedTool, type GradeGateDeps } from './hammocMcpGradeGate.js';
import { accountInfoService } from './accountInfoService.js';
import { cliService } from './cliService.js';
import { codexCliService } from './codexCliService.js';
import { codexInstallService, MANAGED_CODEX_DOWNLOAD_MB } from './codexInstallService.js';
import { diskSpaceMonitor } from './diskSpaceMonitor.js';
import { codexImageCleanupService } from './codexImageCleanupService.js';
import type { ServerInfo, UpdateCheckResult } from '../controllers/serverController.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('hammocMcpAccountEngine');

export const HAMMOC_ACCOUNT_INFO_TOOL = 'hammoc_account_info';
export const HAMMOC_ACCOUNTS_RECONCILE_TOOL = 'hammoc_accounts_reconcile';
export const HAMMOC_ENGINE_STATUS_TOOL = 'hammoc_engine_status';
export const HAMMOC_CODEX_MODELS_TOOL = 'hammoc_codex_models';
export const HAMMOC_CODEX_USAGE_TOOL = 'hammoc_codex_usage';
export const HAMMOC_CODEX_RESET_CREDIT_USE_TOOL = 'hammoc_codex_reset_credit_use';
export const HAMMOC_CODEX_INSTALL_TOOL = 'hammoc_codex_install';
export const HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL = 'hammoc_codex_image_cleanup_preview';
export const HAMMOC_CODEX_IMAGE_CLEANUP_TOOL = 'hammoc_codex_image_cleanup';
export const HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL = 'hammoc_codex_image_cleanup_cancel';
export const HAMMOC_SERVER_STATUS_TOOL = 'hammoc_server_status';

/** Bounds of what the account / engine tools return (hard constraint 8). */
export const ACCOUNT_ENGINE_TOOL_LIMITS = {
  /** Rows of a list (stored accounts, Codex models, reset-credit items). */
  listRows: 100,
  /** Characters of an error / build-failure text relayed to the model. */
  errorChars: 500,
} as const;

/** Injectable dependencies (production defaults = the real modules, resolved at call time). */
export interface AccountEngineToolDeps {
  cachedAccount(): AccountInfoResponse;
  /** Fetch the account again (bundled CLI round-trip, 15 s) — then the cache holds it. */
  refreshAccount(): Promise<void>;
  listAccounts(): Promise<AccountListResponse>;
  reconcileAccounts(): Promise<AccountListResponse>;
  claudeStatus(): Promise<CLIStatusResponse>;
  codexStatus(): Promise<CodexStatusResponse>;
  codexModels(): Promise<CodexModelsResponse>;
  codexUsage(): Promise<CodexUsageResponse>;
  codexResetCredits(): Promise<CodexResetCreditsResponse>;
  /** `expectedAvailable` = the stock the call confirmed (codexCliService.consumeResetCredit). */
  consumeResetCredit(expectedAvailable: number): Promise<CodexResetCreditConsumeResponse>;
  codexInstall: {
    isSupported(): boolean;
    installedPath(): string | null;
    getState(): CodexInstallState;
    /** Start or join the install (cliController.startCodexInstall — the route's own start); resolves once started. */
    start(): Promise<void>;
  };
  serverInfo(): Promise<ServerInfo>;
  buildStatus(): Promise<{ status: string; error?: string }>;
  diskSpace(): Promise<DiskSpaceStatus>;
  checkForUpdate(): Promise<UpdateCheckResult>;
  /** ISSUE-196: the Codex image cleanup (codexImageCleanupService). */
  imageCleanup: {
    preview(idleDays?: number): Promise<CodexImageCleanupPreview>;
    start(idleDays?: number): Promise<{ state: CodexImageCleanupState } | { blocked: NonNullable<CodexImageCleanupPreview['blocked']>['code'] }>;
    cancel(): CodexImageCleanupState;
    getState(): CodexImageCleanupState;
  };
}

// The REST controllers whose shared functions these tools call load only when a tool runs: they
// import the websocket handler (a cycle through this registrar) and resolve the npm path when
// their module loads, which must not happen whenever the MCP service is imported.
const accountController = () => import('../controllers/accountController.js');
const cliController = () => import('../controllers/cliController.js');
const serverController = () => import('../controllers/serverController.js');

function defaultDeps(): AccountEngineToolDeps {
  // Cyclic-import discipline: dereference bindings only when invoked.
  return {
    cachedAccount: () => accountInfoService.getCached(),
    refreshAccount: async () => {
      await accountInfoService.refresh();
    },
    listAccounts: async () => (await accountController()).readAccountList(),
    reconcileAccounts: async () => (await accountController()).reconcileAccountList(),
    claudeStatus: () => cliService.getStatus(),
    codexStatus: () => codexCliService.getStatus(),
    codexModels: () => codexCliService.listModels(),
    codexUsage: () => codexCliService.readRateLimits(),
    codexResetCredits: () => codexCliService.readResetCredits(),
    consumeResetCredit: (expected) => codexCliService.consumeResetCredit(expected),
    codexInstall: {
      isSupported: () => codexInstallService.isSupported(),
      installedPath: () => codexInstallService.installedPath(),
      getState: () => codexInstallService.getState(),
      start: async () => (await cliController()).startCodexInstall(),
    },
    serverInfo: async () => (await serverController()).readServerInfo(),
    buildStatus: async () => (await serverController()).readBuildStatus(),
    diskSpace: () => diskSpaceMonitor.getStatus(),
    checkForUpdate: async () => (await serverController()).checkForUpdate(),
    imageCleanup: codexImageCleanupService,
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────

function cutText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function errText(err: unknown): string {
  return cutText(err instanceof Error ? err.message : String(err), ACCOUNT_ENGINE_TOOL_LIMITS.errorChars);
}

function rows<T>(list: T[], max: number): { shown: T[]; total: number; truncated: boolean } {
  const shown = list.slice(0, max);
  return { shown, total: list.length, truncated: list.length > shown.length };
}

function accountListView(list: AccountListResponse) {
  const r = rows(list.accounts, ACCOUNT_ENGINE_TOOL_LIMITS.listRows);
  return {
    accounts: r.shown,
    activeKey: list.activeKey,
    ...(list.drift ? { drift: list.drift } : {}),
    total: r.total,
    truncated: r.truncated,
  };
}

const CODEX_SIGN_IN_PLACE = 'Settings › Account › ChatGPT Account (Codex)';

const RESET_CREDIT_UNAVAILABLE: Record<NonNullable<CodexResetCreditsResponse['unavailableReason']>, string> = {
  'not-authenticated': `Codex is not signed in (or its sign-in expired) — a person signs in in ${CODEX_SIGN_IN_PLACE}`,
  'apikey-mode': 'Codex runs on an API key, which has no subscription reset credits — there is nothing to spend',
  'probe-failed': 'the ChatGPT backend could not be read — try again shortly',
};

const CONSUME_FAILURE: Record<NonNullable<CodexResetCreditConsumeResponse['failureReason']>, string> = {
  'not-applicable': `there was no credit left to spend — nothing was spent; check the stock with ${HAMMOC_CODEX_USAGE_TOOL} { includeResetCredits: true }`,
  'stock-changed': `the stock is no longer the one confirmed (another spend came first) — nothing was spent; read it again with ${HAMMOC_CODEX_USAGE_TOOL} { includeResetCredits: true } and ask the person before spending another`,
  'not-authenticated': `Codex is not signed in (or its sign-in expired) — a person signs in in ${CODEX_SIGN_IN_PLACE}`,
  'apikey-mode': 'Codex runs on an API key, which has no subscription reset credits — there is nothing to spend',
  'request-failed': 'the spend request failed',
  'not-effective':
    'the re-read could not confirm the reset — the credit may already be spent. Do NOT call again; check with ' +
    `${HAMMOC_CODEX_USAGE_TOOL} { includeResetCredits: true } and tell the person`,
};

// ── Registrar ────────────────────────────────────────────────────────────────────────────

/**
 * Register the Story 61.9 account / engine / server tools on an McpServer. Called per MCP
 * session by `hammocMcpService.buildServer()` (the bundle-guarded server — all eight are the
 * `settings` bundle's). `gateDeps` overrides the grade gate's deps in unit tests.
 */
export function registerAccountEngineTools(server: McpServer, deps: AccountEngineToolDeps = defaultDeps(), gateDeps?: GradeGateDeps): void {
  const L = ACCOUNT_ENGINE_TOOL_LIMITS;

  // ── R1: hammoc_account_info ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_ACCOUNT_INFO_TOOL,
      grade: 'R1',
      title: 'Read the signed-in Claude account and the stored accounts',
      description:
        'Read the Claude account Hammoc is signed in with (email, organization, subscription, API provider — as the ' +
        'settings screen shows it) and the stored account list (token-free: key, email, tier, which one is active, a ' +
        "slot marked suspect) with `drift` when the ledger's active account disagrees with the credential on disk. " +
        '`refresh: true` asks the engine again (a short bundled-CLI round-trip) instead of the value read at start. ' +
        `Fix a drift with ${HAMMOC_ACCOUNTS_RECONCILE_TOOL}. Claude subscription limits: hammoc_usage_status. Signing ` +
        'in, out or switching accounts is the person\'s.',
      inputSchema: { refresh: z.boolean().optional().describe('Ask the engine again (default: the value Hammoc holds).') },
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async (args) => {
      let account: AccountInfoResponse;
      let list: AccountListResponse;
      try {
        if (args.refresh === true) await deps.refreshAccount();
        account = deps.cachedAccount();
        list = await deps.listAccounts();
      } catch (err) {
        return mcpToolError(`Could not read the account information: ${errText(err)}`);
      }
      return toolResult(account.account?.email ? `Signed in as ${account.account.email}.` : 'No Claude account information is available.', {
        account: account.account,
        fetchedAt: account.fetchedAt,
        ...accountListView(list),
      });
    },
    gateDeps,
  );

  // ── R2: hammoc_accounts_reconcile ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_ACCOUNTS_RECONCILE_TOOL,
      grade: 'R2',
      title: "Reconcile Hammoc's stored-account record",
      description:
        "Repair the stored-account record as the drift banner's button does: the integrity check runs again and the " +
        "ledger's active marker is set to the account that owns the credential on disk. No credential is written, no " +
        `engine restarts and no account is switched. Use it when ${HAMMOC_ACCOUNT_INFO_TOOL} reports \`drift\`. A Codex ` +
        'session needs the danger-full-access sandbox. Returns the account list afterwards.',
      inputSchema: {},
      annotations: { openWorldHint: false },
      target: () => ({ global: true }),
      screen: 'account',
    },
    async () => {
      let list: AccountListResponse;
      try {
        list = await deps.reconcileAccounts();
      } catch (err) {
        return mcpToolError(`Could not reconcile the account record: ${errText(err)}`);
      }
      log.info(`MCP accounts_reconcile: drift=${list.drift ? 'remains' : 'none'}`);
      return toolResult(list.drift ? 'Reconciled — a drift is still reported (see `drift`).' : 'Reconciled — the record matches the credential on disk.', accountListView(list));
    },
    gateDeps,
  );

  // ── R1: hammoc_engine_status ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_ENGINE_STATUS_TOOL,
      grade: 'R1',
      title: 'Read the Claude CLI and Codex install / sign-in state',
      description:
        "Read both engines' state as the onboarding and settings screens do: `claude` — CLI installed, signed in, API " +
        'key set, when the subscription session and the current access token expire; `codex` — installed (the version ' +
        'Hammoc pins and whether this platform has it), signed in (mode, account email, plan), and the managed ' +
        `install's progress (\`install.phase\`). Follow a ${HAMMOC_CODEX_INSTALL_TOOL} here.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async () => {
      const [claude, codex] = await Promise.all([
        deps.claudeStatus().catch((err: unknown) => ({ error: errText(err) })),
        deps.codexStatus().catch((err: unknown) => ({ error: errText(err) })),
      ]);
      return toolResult('Engine install / sign-in state.', { claude, codex });
    },
    gateDeps,
  );

  // ── R1: hammoc_codex_models ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_CODEX_MODELS_TOOL,
      grade: 'R1',
      title: 'List the Codex models',
      description:
        "List the Codex models this account can use, as the Codex model picker does (the list is cached for 10 minutes; the " +
        "default is read again once the Codex config files change): id, display " +
        'name, whether it is the default, its reasoning efforts and service tiers. Use the values with ' +
        'hammoc_settings_update (`codexDefaultModel` / `codexDefaultEffort` / `codexDefaultServiceTier`).',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
      target: () => ({}),
    },
    async () => {
      let res: CodexModelsResponse;
      try {
        res = await deps.codexModels();
      } catch (err) {
        return mcpToolError(`Could not list the Codex models: ${errText(err)}`);
      }
      const r = rows(res.models, L.listRows);
      return toolResult(res.error ? `The Codex models could not be read: ${cutText(res.error, L.errorChars)}` : `${r.shown.length} Codex model(s).`, {
        models: r.shown,
        total: r.total,
        truncated: r.truncated,
        ...(res.error ? { error: cutText(res.error, L.errorChars) } : {}),
      });
    },
    gateDeps,
  );

  // ── R1: hammoc_codex_usage ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_CODEX_USAGE_TOOL,
      grade: 'R1',
      title: 'Read Codex usage and reset credits',
      description:
        "Read the Codex account's live usage windows (used percent, window length in minutes, reset time in epoch " +
        'seconds, plan) as the Codex account section does. `includeResetCredits: true` also reads the rate-limit reset ' +
        'credit stock from the ChatGPT backend (up to ~20 s): `availableCount` (what ' +
        `${HAMMOC_CODEX_RESET_CREDIT_USE_TOOL} restates as \`confirm\`), each credit's expiry, whether a limit is reached. ` +
        'A reason is given when Codex is not installed or not signed in. Claude subscription limits: hammoc_usage_status.',
      inputSchema: { includeResetCredits: z.boolean().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
      target: () => ({}),
    },
    async (args) => {
      let usage: CodexUsageResponse;
      let credits: CodexResetCreditsResponse | undefined;
      try {
        [usage, credits] = await Promise.all([
          deps.codexUsage(),
          args.includeResetCredits === true ? deps.codexResetCredits() : Promise.resolve(undefined),
        ]);
      } catch (err) {
        return mcpToolError(`Could not read the Codex usage: ${errText(err)}`);
      }
      let resetCredits: Record<string, unknown> | undefined;
      if (credits) {
        const items = credits.credits?.items ? rows(credits.credits.items, L.listRows) : undefined;
        resetCredits = {
          ...credits,
          ...(credits.credits && items ? { credits: { ...credits.credits, items: items.shown, ...(items.truncated ? { itemsTruncated: true } : {}) } } : {}),
          ...(credits.errorMessage ? { errorMessage: cutText(credits.errorMessage, L.errorChars) } : {}),
        };
      }
      return toolResult(usage.unavailableReason ? `Codex usage is unavailable (${usage.unavailableReason}).` : 'Codex usage.', {
        usage: { ...usage, ...(usage.errorMessage ? { errorMessage: cutText(usage.errorMessage, L.errorChars) } : {}) },
        ...(resetCredits ? { resetCredits } : {}),
      });
    },
    gateDeps,
  );

  // ── R5: hammoc_codex_reset_credit_use ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_CODEX_RESET_CREDIT_USE_TOOL,
      grade: 'R5',
      title: 'Spend one Codex rate-limit reset credit',
      description:
        "Spend one of the Codex account's rate-limit reset credits, as the Codex account section's button does: the " +
        'usage windows start over now instead of waiting for the reset. Cannot be undone, and the weekly reset schedule ' +
        `may move. \`confirm\` must restate the credits left NOW — \`availableCount\` from ${HAMMOC_CODEX_USAGE_TOOL} ` +
        '{ includeResetCredits: true } — as a string; a retry after a spend therefore no longer matches and is refused. ' +
        'Use it only when the person asked for it. A Codex session needs the danger-full-access sandbox. Returns whether ' +
        'the reset took effect and the stock before / after.',
      inputSchema: { confirm: z.string().describe('The reset credits left now, e.g. "3" — confirms spending one.') },
      annotations: { destructiveHint: true, openWorldHint: true },
      target: async () => {
        const read = await deps.codexResetCredits();
        if (!read.credits) {
          throw new GradeTargetError(
            `Refused: the reset-credit stock could not be read (${read.unavailableReason ? RESET_CREDIT_UNAVAILABLE[read.unavailableReason] : `no stock in the answer — read it with ${HAMMOC_CODEX_USAGE_TOOL} { includeResetCredits: true } and try again`}), so the spend cannot be confirmed. Nothing was spent.`,
          );
        }
        return { global: true, confirm: String(read.credits.availableCount) };
      },
      screen: 'codex-account',
    },
    async (args) => {
      let result: CodexResetCreditConsumeResponse;
      try {
        // The confirmed stock rides the spend: checked again where spends are serialized, so a
        // second call confirming the same stock spends nothing (RU-05.3 v2 #3).
        result = await deps.consumeResetCredit(Number(args.confirm));
      } catch (err) {
        return mcpToolError(`The reset-credit spend failed: ${errText(err)}. Check the stock with ${HAMMOC_CODEX_USAGE_TOOL} { includeResetCredits: true } before anything else.`);
      }
      const before = Number(args.confirm);
      const after = result.credits?.availableCount;
      log.info(`MCP codex_reset_credit_use: applied=${result.applied}${result.failureReason ? `, reason=${result.failureReason}` : ''}`);
      return toolResult(
        result.applied
          ? 'Spent one reset credit — the Codex usage windows started over.'
          : `The reset did not take effect: ${result.failureReason ? CONSUME_FAILURE[result.failureReason] : 'unknown outcome'}.`,
        {
          applied: result.applied,
          creditsBefore: before,
          ...(after !== undefined ? { creditsAfter: after } : {}),
          ...(result.failureReason ? { failureReason: result.failureReason } : {}),
          ...(result.errorMessage ? { errorMessage: cutText(result.errorMessage, L.errorChars) } : {}),
          ...(result.credits ? { credits: result.credits } : {}),
        },
      );
    },
    gateDeps,
  );

  // ── R2: hammoc_codex_install ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_CODEX_INSTALL_TOOL,
      grade: 'R2',
      title: 'Install the Codex CLI version Hammoc pins',
      description:
        "Start the managed install of the Codex CLI version Hammoc pins (into Hammoc's own folder), as the Codex " +
        `[Install] button does, and answer at once — a download of up to about ${MANAGED_CODEX_DOWNLOAD_MB} MB. Already installed: nothing ` +
        `changes. Already running: this joins it. Follow the progress with ${HAMMOC_ENGINE_STATUS_TOOL} ` +
        '(`codex.install.phase`: downloading → verifying → extracting → idle, or failed with a reason). Signing in to ' +
        "Codex afterwards is the person's. A Codex session needs the danger-full-access sandbox.",
      inputSchema: {},
      annotations: { openWorldHint: true },
      target: () => ({ global: true }),
      screen: 'codex-account',
    },
    async () => {
      const install = deps.codexInstall;
      if (!install.isSupported()) {
        return mcpToolError(
          'Nothing was installed: Hammoc has no pinned Codex build for this platform (unsupported-platform), and it runs only its own managed ' +
            'copy (never a codex on PATH) — Codex cannot be used on this server. Tell the person; Claude conversations are unaffected.',
        );
      }
      let outcome: 'already-installed' | 'joined' | 'started';
      if (install.installedPath()) {
        outcome = 'already-installed';
      } else {
        outcome = isCodexInstallActive(install.getState()) ? 'joined' : 'started';
        await install.start();
        log.info(`MCP codex_install: ${outcome}`);
      }
      let status: CodexStatusResponse;
      try {
        status = await deps.codexStatus();
      } catch (err) {
        return mcpToolError(`The install ${outcome === 'already-installed' ? 'was not needed' : 'started'}, but the Codex status could not be read: ${errText(err)}`);
      }
      return toolResult(
        outcome === 'already-installed'
          ? `Codex ${status.pinnedVersion} is already installed — nothing changed.`
          : `${outcome === 'started' ? 'Started' : 'Joined'} the Codex ${status.pinnedVersion} install — follow it with ${HAMMOC_ENGINE_STATUS_TOOL}.`,
        { outcome, pinnedVersion: status.pinnedVersion, cliInstalled: status.cliInstalled, install: status.install },
      );
    },
    gateDeps,
  );

  // ── ISSUE-196: Codex image cleanup ──
  const idleDaysSchema = z
    .number()
    .int()
    .min(1)
    .max(3650)
    .optional()
    .describe('Days a conversation record must have gone unwritten to be cleaned (default 1).');
  const CLEANUP_BLOCK: Record<NonNullable<CodexImageCleanupPreview['blocked']>['code'], string> = {
    'backup-running': 'a backup or restore is running — wait until it finishes (the cleanup would race it on the same files)',
    'already-running': `a cleanup is already running — follow it with ${HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL}`,
    'sqlite-unsupported': "this server's Node.js cannot open the Codex history index (node:sqlite needs Node.js 22.5 or later)",
  };

  // ── R1: hammoc_codex_image_cleanup_preview ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL,
      grade: 'R1',
      title: 'Preview the Codex image cleanup and read its progress',
      description:
        'Read what the Codex image cleanup would look at and how the current or last round went — read only. The ' +
        "cleanup frees disk space in finished Codex conversation records: pictures tools returned BEFORE a record's last " +
        'compaction are removed (the engine never sends them again; the restored transcript shows a "removed" note in their ' +
        "place), and every generated picture's inline base64 copy is removed while its PNG stays on disk. Records written " +
        'within the idle window, records a conversation is answering in, and records another conversation points into by ' +
        'byte position are left alone. Returns { preview: { candidates, candidateBytes, totalRecords, totalBytes, skipped, ' +
        'historyIndexBytes, lastBackupAt, backupRunning, blocked }, state: { status, done, total, changed, bytesBefore, ' +
        `bytesAfter, imagesRemoved, generatedStripped, imageCopyBytesFreed, historyIndexBytesFreed, errors } }. Run it with ${HAMMOC_CODEX_IMAGE_CLEANUP_TOOL}.`,
      inputSchema: { idleDays: idleDaysSchema },
      annotations: { readOnlyHint: true },
      target: () => ({ global: true }),
    },
    async (args) => {
      const preview = await deps.imageCleanup.preview(args.idleDays as number | undefined);
      return toolResult(
        `${preview.candidates} Codex records (${Math.round(preview.candidateBytes / 1e6)} MB) are idle for ${preview.idleDays}+ days.`,
        { preview, state: deps.imageCleanup.getState() },
      );
    },
    gateDeps,
  );

  // ── R5: hammoc_codex_image_cleanup ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_CODEX_IMAGE_CLEANUP_TOOL,
      grade: 'R5',
      title: 'Remove old pictures from finished Codex conversation records',
      description:
        "Start the Codex image cleanup in the background, as Settings › Codex Global Settings › Image cleanup does, and answer at once. " +
        "Pictures removed from a record are gone from this machine (a backup made before keeps them); the conversations stay " +
        'resumable and the engine rebuilds its history index for every record that changes. ' +
        `\`confirm\` must restate the candidate count NOW — \`preview.candidates\` from ${HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL} with the same ` +
        'idleDays — as a string. Use it only when the person asked for it. Follow the round with ' +
        `${HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL} (state), stop it with ${HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL}.`,
      inputSchema: {
        idleDays: idleDaysSchema,
        confirm: z.string().describe('The candidate count from the preview, e.g. "412" — confirms the cleanup.'),
      },
      annotations: { destructiveHint: true },
      target: async (args) => {
        const preview = await deps.imageCleanup.preview(args.idleDays as number | undefined);
        if (preview.blocked) throw new GradeTargetError(`Refused: ${CLEANUP_BLOCK[preview.blocked.code]}. Nothing changed.`);
        return { global: true, confirm: String(preview.candidates) };
      },
      screen: 'codex-image-cleanup',
    },
    async (args) => {
      const started = await deps.imageCleanup.start(args.idleDays as number | undefined);
      if ('blocked' in started) return mcpToolError(`The cleanup did not start: ${CLEANUP_BLOCK[started.blocked]}. Nothing changed.`);
      log.info(`MCP codex_image_cleanup: started (idleDays=${started.state.idleDays})`);
      return toolResult(`Started the Codex image cleanup — follow it with ${HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL}.`, { state: started.state });
    },
    gateDeps,
  );

  // ── R2: hammoc_codex_image_cleanup_cancel ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_CODEX_IMAGE_CLEANUP_CANCEL_TOOL,
      grade: 'R2',
      title: 'Stop the running Codex image cleanup',
      description:
        'Stop the Codex image cleanup after the record it is on. Records already cleaned stay cleaned; the rest are untouched. ' +
        `Nothing running: nothing changes. Read the outcome with ${HAMMOC_CODEX_IMAGE_CLEANUP_PREVIEW_TOOL}.`,
      inputSchema: {},
      target: () => ({ global: true }),
      screen: 'codex-image-cleanup',
    },
    async () => {
      const state = deps.imageCleanup.cancel();
      return toolResult(state.status === 'running' ? 'The cleanup stops after the current record.' : 'No cleanup is running — nothing changed.', { state });
    },
    gateDeps,
  );

  // ── R1: hammoc_server_status ──
  registerGradedTool(
    server,
    {
      name: HAMMOC_SERVER_STATUS_TOOL,
      grade: 'R1',
      title: "Read the Hammoc server's info, disk space and update state",
      description:
        "Read the Hammoc server's state as the settings screen's about section and the disk banner show it: version, " +
        'host name, listen address and port, LAN address, development / debug mode; the build / update state; the disk ' +
        'space check (volumes below the warning threshold, the thresholds in bytes). `checkUpdate: true` also asks the ' +
        'npm registry for the latest version (up to 30 s; `supported: false` in a development checkout). Updating or ' +
        "restarting the server is the person's — it cuts every conversation.",
      inputSchema: { checkUpdate: z.boolean().optional() },
      annotations: { readOnlyHint: true, openWorldHint: true },
      target: () => ({}),
    },
    async (args) => {
      let diskSpace: DiskSpaceStatus;
      try {
        diskSpace = await deps.diskSpace();
      } catch (err) {
        return mcpToolError(`Could not read the disk space: ${errText(err)}`);
      }
      const build = await deps.buildStatus();
      let update: Record<string, unknown> | undefined;
      if (args.checkUpdate === true) {
        const u = await deps.checkForUpdate();
        update = u.ok
          ? { supported: true, currentVersion: u.currentVersion, latestVersion: u.latestVersion, updateAvailable: u.updateAvailable }
          : u.reason === 'not-applicable'
            ? { supported: false, reason: 'a development checkout updates by rebuilding, not from npm' }
            : { supported: true, error: 'the npm registry could not be asked — try again later' };
      }
      return toolResult('Hammoc server state.', {
        server: await deps.serverInfo(),
        build: { ...build, ...(build.error ? { error: cutText(build.error, L.errorChars) } : {}) },
        diskSpace,
        ...(update ? { update } : {}),
      });
    },
    gateDeps,
  );
}
